# RPA Control protocol (`rpa-control/1`)

RPA Control connects the Windows machines. Machines dial out to it, n8n workers ask it for a machine, and it joins the
two. RPA Queue holds the work queues, and speaks the queue part of this protocol
([Without the machine side](#without-the-machine-side)). This page describes what goes over the wire between the three, exactly enough that the three
implementations (RPA Control, the n8n node's engine, and the RPA Supervisor, the Windows service on each machine) can
be checked against each other. You need it to debug a connection, write a test double, or review the security of the
design. You do not need it to install or use RPA Control.

```
                         worker leg                                machine leg
 n8n worker ──── GET /v1/connect (WebSocket) ───▶ RPA Control ◀─── GET /v1/machine (WebSocket) ──── RPA Supervisor
                                                       ▲                                              (machine)
                                                       └──── GET /v1/data/<channel> (WebSocket) ──────────┘
                                                                 data channel, opened by the machine
```

A run goes like this:

1. A machine keeps one connection open to RPA Control, the **machine leg**. It proves who it is by signing a random
   value the service sends, then reports a **heartbeat** every 20 seconds.
2. A worker opens the **worker leg** with its client key and names a machine or a pool. RPA Control checks the request
   and either refuses it over HTTP or accepts the WebSocket at once; the worker then waits on the open connection.
3. RPA Control picks a free machine and sends it `open` with a new channel id. The machine opens a **data channel**
   for that id, signed again.
4. RPA Control sends the worker `ready` with the machine's name, and from then on passes every message between the
   worker and the machine unchanged. Inside, the worker speaks the desktop runner's own JSON-RPC protocol 1, exactly
   as it does when it reaches a runner directly.

Everything runs over TLS. There is no second layer of encryption inside the connection: RPA Control is trusted in the
way n8n is.

Terms used on this page:

- **Bot user**: the Windows user account on a machine that runs are carried out as.
- **Step set** (a **bot** in the n8n node): a named, versioned and signed list of steps that the RPA node runs.
- **Desktop runner**: the program on the Windows machine that carries out desktop steps in the bot user's session. It
  speaks JSON-RPC (protocol 1) over a WebSocket.
- **Audit log**: RPA Control's record of who did what (enrollments, channels opened, revocations), kept apart from its
  ordinary logs.
- **Admin API**: RPA Control's HTTP API for administrators (approving, revoking and releasing machines, issuing
  tokens and keys). It is not part of this protocol.

## Conventions

**Control messages** are JSON objects sent as WebSocket text messages, one object per message, with a `type` field.
The same rules apply to every JSON body in this protocol (enrollment, errors, run metadata, work queues):

- At most **1 MiB** (1,048,576 bytes of UTF-8) per message, except a work queue add and a claim answer (at most
  **16 MiB** each, see [Work queues](#work-queues)). Before a machine has authenticated (until its `welcome`), at most **4,096 bytes** per
  message in both directions: what the machine sends (an `auth` is about 200) and what it receives, the `challenge`
  and the `welcome` included. A larger one closes the connection with `too_large`.
- Control messages are text messages only. A binary message on the machine leg (before or after `welcome`) is
  `invalid_message`, and the receiver closes the leg. Data channels carry binary messages by design.
- The text is a JSON object (not an array or a string), nested at most **32** levels deep (the object itself is level
  1), and every string in it, names included, is valid UTF-16 (no unpaired surrogate, escaped or not).
- **Fields this version does not know are ignored**, so a newer peer can add fields. A **type** this version does not
  know is ignored too: the parsers report it as `unknown_type`, the receiver drops the message, and no peer closes a
  connection over it.
- An optional field is either absent or valid. `null` is never a valid value.
- If a field name appears twice, the last one counts.
- Values are checked in the order the tables below list them, and a refusal names the first field that is wrong. All
  three implementations refuse the same input with the same code and field.
- Strings are compared exactly, with case, with one exception: machine, pool and queue **names** are compared without
  regard to ASCII case (A to Z only), everywhere (enrollment, `name_taken`, the connect target, a client key's scope,
  a queue claim). They are sent and shown as first written. Header names are compared without ASCII case; header
  values with case (`Bearer` must be written so). A header of this protocol given more than once (two
  `Authorization` headers, say) is refused: `401` `unauthorized` for `Authorization`, `400` `invalid_message` for the
  others.
- A whole number is a JSON number whose value is whole: `3.0` reads as 3.
- `Retry-After` is a whole number of seconds (the digits 0 to 9, spaces and tabs around them allowed). A client reads a
  value above 3,600 as 3,600 and ignores any other form (an HTTP date, a fraction, a list). An answer with two or more
  `Retry-After` headers has none: something on the path added one, and the client cannot tell which is RPA Control's.
- Field names are camelCase. Stored status values are written as stored (`in_progress`).
- **RPA Control is served at the root of its host.** A client replaces any path of the service URL it is configured
  with by the paths on this page: `https://rpa.example.com/control/` reaches `https://rpa.example.com/v1/machine`.
  Publishing RPA Control under a path prefix (a reverse proxy that serves it at `/control/`) is not supported in
  version 1.

**Formats** used throughout. Each is a pattern in `constants.json` that all three implementations build their checks
from; `^` and `$` mark the very start and end of the value, so no line break can follow.

| Name | Format |
|---|---|
| machine id | 1 to 64 of `A-Z a-z 0-9 _ -`. RPA Control makes it at enrollment from 16 random bytes, written as a UUID (36 characters). The format also takes other ids, such as the 22 characters of the example under [Signatures](#signatures). |
| name (machine, pool, queue) | 1 to 63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit. |
| nonce | 32 random bytes as 64 lowercase hex digits. |
| channel id | 16 random bytes as 32 lowercase hex digits. |
| hash, fingerprint | SHA-256 as 64 lowercase hex digits. |
| secret | A type prefix, then 32 random bytes in base64url without padding (43 characters). See [Secrets](#secrets). |
| signature | ECDSA P-256 signature as `r` and `s`, 32 bytes each (64 bytes, the form Windows CNG produces), in base64url without padding (86 characters). |
| public key | P-256 public key as SubjectPublicKeyInfo DER with an uncompressed point (91 bytes, starting with the bytes that name P-256), in base64url without padding (122 characters). The point must be on the curve, with both coordinates below the field prime. |
| version | `major.minor.patch` (1 to 9 digits each), optionally `-` and a pre-release label of 1 to 40 of `0-9 A-Z a-z . -`, for example `0.3.0-beta.1`. |
| audience | The host a machine dialled and its port: a host of 1 to 253 of `a-z 0-9 . -` starting with a letter or digit, `:`, and the port (1 to 65535, no leading zero), for example `rpa.example.com:443`. See [Signatures](#signatures). |
| feature | 1 to 32 of `a-z 0-9 -`. |
| enumeration value | 1 to 32 of `A-Z a-z 0-9`, starting with a letter. |
| queue enumeration value | 1 to 32 of `a-z 0-9 _`, starting with a letter, for example `in_progress`. |
| time | RFC 3339 in UTC with milliseconds, for example `2026-12-02T09:30:00.000Z`, from RPA Control's clock. It must be a real time: written back from its value it gives the same text, so 31 February, 29 February of a common year and second 60 are refused. |

Base64url is always the one canonical spelling: no padding, no `+` or `/`, and unused bits at the end are zero.

**WebSocket frames.** "Ping" on this page is a WebSocket ping frame, answered with a pong frame. A peer checks every
size limit on a frame's declared length when the frame's header arrives, before it buffers the payload. A control
frame (close, ping, pong) has at most 125 bytes and is never fragmented; a longer one closes the connection with 1002
at its header. A message has at most **8,192** fragments (more: close 1009), and no fragment but the last may be empty
(close 1002). A sender's fragments are at least **16 KiB** each, except the last. A close code outside 1000 to 1003,
1007 to 1014 and 3000 to 4999 is answered with 1002. A client offers no sub-protocol and no extension, and RPA Control
answers the upgrade without `Sec-WebSocket-Protocol` and `Sec-WebSocket-Extensions`; a client fails a `101` that
names either (as RFC 6455 says) and backs off. After a close frame was sent or received, an end waits at most
**1 second** for the peer to end the TCP connection, then ends it itself: a peer that sends a close frame and keeps
the connection open does not hold the other end.

**Clocks.** Every wait and window in this protocol (the timeouts, the heartbeat times, the minute of data channel
attempts, the 60 seconds a leg must stay authenticated) runs on a monotonic clock, which does not move when the
system's wall clock is set. Only times written into messages (the `time` format) come from a wall clock.

**Open enumerations.** Where a receiver only records a value, the value is any enumeration value (format above), and
the receiver keeps one it does not know as it is:

| Field | Known values |
|---|---|
| heartbeat `mode` | `unattended`, `autoSignIn`, `signedIn` |
| heartbeat `session` | `active`, `disconnected`, `signedOut`, `other` |
| run metadata `mode` | `run`, `repair`, `proof`, `import`, `try` |
| enrollment answer `status` | `active`, `pending`. Any other status counts as not active. |
| work queue item answer `status` (a queue enumeration value) | `new`, `deferred`, `in_progress`, `done`, `failed`, `review`. A client reports any other status as given. |
| work queue item answer `failureKind` (a queue enumeration value) | `business`, `system`, `cancelled`. A client reports any other kind as given. |

**Features.** `welcome` (RPA Control's), `heartbeat` (the machine's) and `ready` (the machine's, passed to the worker)
may carry `features`: a list of at most 32 feature tokens, naming what a peer supports beyond version 1. Version 1
defines one, `resumable-channel` ([Resumable data channel](#resumable-data-channel)); a receiver keeps tokens it does
not know and ignores them.

## Errors

A refusal over HTTP (before or instead of a WebSocket upgrade) has a JSON body:

```json
{ "error": "no_free_machine", "message": "No machine was free within the wait." }
```

`error` is a code (`a-z`, `0-9`, `_`, starting with a letter, at most 64 characters). A client keeps a code it does
not know as it is. `message` is plain language, at most 2,000 characters, and names only what the caller already
knows: never a secret, a value the caller sent, or anything about a machine or pool the caller may not see. A body
that is not such an object (a proxy's error page) is not an error of the client: it goes by the HTTP status alone. A
client reads at most **64 KiB** of a refusal's body; a longer one is not an error body of this protocol either (RPA
Control's are far smaller). A refusal that ends before its body does (the connection drops before the length it
announced, or before its last chunk) is no answer at all: the client treats it as a broken connection, whatever its
status.

A WebSocket connection that a peer ends for a reason closes with the code's close code and the error code as the close
reason. RPA Control never forwards a peer's close code: when one side of a joined connection (a worker and a machine's
data channel) closes or breaks, RPA Control closes the other side with close code **1001** and an empty reason.

What a client does next (B: back off and retry; P: try again after 60 to 90 seconds; L: parked, try again after 60 to
90 minutes and report it; S: stop and report; empty: that side never gets the code). Nothing stops a machine for
good: `machine_revoked` and `machine_released` park it, and only on a close on a connection where the machine had sent
its `auth`; an HTTP refusal is at most P for a machine (see Reconnecting). S is a worker's only:

| Code | HTTP | Close | Sent by | Machine | Worker | When |
|---|---|---|---|---|---|---|
| `invalid_message` | 400 | 4400 | any | B | S | A message, request or body does not follow this protocol. |
| `unknown_type` | | | none | | | A parser's result only: a message of a type this version does not know (ignored). |
| `too_large` | 413 | 1009 | any | B | S | Over a size limit. |
| `unauthorized` | 401 | 4401 | service | B | S | A missing or wrong client key, or a machine signature that does not verify. |
| `forbidden` | 403 | | service | P | S | The client key does not reach that machine or pool. An unknown machine or pool gets the same answer; a pool is known once a machine has enrolled in it. |
| `policy_invalid` | 403 | | service | P | S | RPA Control requires a policy hash (see [Worker leg](#worker-leg)) and the worker sent none. |
| `token_invalid` | 403 | | service | P | S | Enrollment: the token is unknown, expired or used up (one answer for all three). |
| `proof_invalid` | 400 | | service | P | S | Enrollment: a proof does not verify. |
| `name_taken` | 409 | | service | P | S | Enrollment: the name belongs to another machine, or to a revoked one not yet released, or the key is enrolled under another name. |
| `no_free_machine` | 409 | 4503 | service | P | S | No machine was free within the wait (409 when RPA Control knows at once, for example `waitMs=0`). |
| `lock_lost` | 409 | | service | P | S | Work queues: the lock token is not the item's, the item is unknown, or its lock ran out. |
| `machine_revoked` | 410 | 4410 | service | L | S | The machine was revoked. |
| `machine_pending` | | 4403 | service | P | S | The machine waits for an admin to approve it. |
| `machine_released` | | 4404 | service | L | S | An admin released the machine's name; the machine must enroll again. |
| `auth_timeout` | | 4408 | service | B | B | The machine did not authenticate within 10 seconds. |
| `machine_duplicate` | | 4409 | service | B | B | Another connection with the same machine id is alive (for example a cloned disk). |
| `runner_busy` | | 4423 | worker | | B | The runner still refused `run.begin` as busy after the worker tried it for 10 seconds (RPA Control never forwards it, so a machine never gets it). |
| `too_many_connections` | 429 | | service | B | B | Too many connections from one address have not authenticated yet, machine legs hold their share of RPA Control's connections, or RPA Control keeps its last connections for short requests. |
| `rate_limited` | 429 | 4429 | service | B | B | Too many messages from a machine, a client key over one of its caps, or a work queue claim that would wait while RPA Queue keeps its last connections for short requests. |
| `not_leader` | 503 | 1012 | service | B | B | This replica does not lead. |
| `internal_error` | 500 | 1011 | service | B | B | Something failed inside RPA Control. |

**Reconnecting.** A client decides on what the peer sent: a refusal's status and JSON body, or a close's code and
reason. A close the client sent itself is never an input.

- The code decides: the error code of the JSON body or the close reason, when the table knows it. Without a code the
  table knows (a proxy stripped the reason, or a later version's code), a close code the table knows decides, as its
  row (4408 alone is `auth_timeout`). Only then does the class decide: the HTTP status, or a close code 4000 to 4999
  as the status it ends in (4429 as 429). 5xx and 429 back off and retry; any other 4xx is P for a machine and S for a
  worker. Any other status (a 1xx other than 101, a 2xx, a 3xx such as a captive portal's redirect) backs off and
  retries. A standard close code (1001, 1006, 1012 and so on) or no answer at all backs off and retries. The reason
  decides before the close code: a close 4410 whose reason is `machine_pending` is P, a close 4404 whose reason is
  `machine_duplicate` backs off and retries.
- **No answer is final for a machine.** In version 1, RPA Control's answers are authenticated by TLS only: a machine
  signs what it sends, but nothing RPA Control sends is signed. Anything that can answer inside a TLS connection the
  machine trusts (a TLS-inspecting proxy with a certificate the machine trusts, or anyone holding RPA Control's
  certificate) can send a `challenge`, a `revoked` message or any close, and a machine answers any `challenge` with
  its `auth`. So none of RPA Control's answers stops a machine for good. Where a worker stops (S), a machine is parked
  (L): it waits 60 minutes plus a random part of up to half of it (60 to 90 minutes) and asks again, for as long as the
  answer repeats; it keeps its key and its enrollment, reports that it is parked (the code it was told, when, and when
  it asks next), and goes back to normal by itself on its first `welcome`. A revoked machine therefore costs RPA
  Control one signature check an hour. A machine is removed for good on the machine itself (its RPA Supervisor is
  uninstalled, or its key removed).
- A machine is parked only on a connection where it had sent its `auth`: on a close whose code, by the rule above, is
  `machine_revoked` or `machine_released` (a close whose reason is one of them, whatever its close code, or a close
  4410 or 4404 without a reason the table knows), or on a `revoked` message. Before its `auth`, such a close is P and
  such a message is ignored.
- **An HTTP refusal never parks a machine**, whatever its status and body. The upgrade of the machine leg carries no
  credential, so RPA Control cannot know which machine asks, and anything on the path with a certificate the machine
  trusts (a TLS-inspecting proxy) or a cache could answer `410 {"error":"machine_revoked"}` to every machine behind it.
  Such a refusal is at most P, as is every refusal without a protocol body (a proxy's 401, 403 or 404 page): one wrong
  proxy setting must never need a visit to every machine. A worker's requests carry its client key, so a worker acts
  on the table as it stands.
- A data channel that is refused, or that does not open, is not tried again, except after an answer `503`
  `not_leader` (the rule for one-shot requests below): the machine reports the failure, keeps its machine leg as it
  is, and acts on the next `open` (RPA Control's 10 second rule frees the reservation). No answer on a data channel
  parks or delays the machine.
- **One-shot requests answered `not_leader`.** A machine's data channel open (after `open` or `resume`) and its
  enrollment are one-shot requests: the only answer after which a machine sends one again is `503` `not_leader`. It
  sends the same request again on a new connection after 250 ms plus a random part of up to half of that
  (`notLeaderRetryMs`, `retryJitterPercent`), as long as the next try starts within the request's time: the 10 seconds
  of the `open` (or of the `resume`) for a data channel, the 60 seconds of `connectTimeoutMs` from the first try for an
  enrollment. It does not wait for `Retry-After` here. Any other answer, and a connection that breaks or gets no answer,
  ends the request as before: after those the machine cannot know whether RPA Control acted on it. A client that
  cannot read the answer's body (a WebSocket upgrade where the platform gives the status only) goes by the status: in
  this protocol `503` is `not_leader`'s alone. The replica that answers `not_leader` may have read the request first:
  it answers before reading anything when it knows it does not lead, but one that loses the lease while it handles a
  request reads the body and then finds, in the check every write makes after `BEGIN`, that it may not write. Either
  way it has spent and kept nothing: no token use, no machine, no key, no record of the request or its proof (an
  enrollment's proof covers no time or nonce). So the same request, sent again, is the same request. An enrollment
  sends the same body each time, made once with the key made for it; a data channel the same `Authorization`. The
  shared cases are in `not-leader-again.json`.
- **A worker's connect answered `not_leader`.** A worker's connect (the open of a run's channel) refused with `503`
  `not_leader`, or closed with `not_leader` before `ready`, is sent again on a new connection after the same 250 ms
  plus a random part of up to half of that, without waiting for `Retry-After`, as long as the next try starts within
  the run's time and the wait for a free machine (from the first try). From the fifth `not_leader` in a row it waits by
  the leader backoff below instead, so a balancer that keeps sending it to the replica that does not lead gets a try
  every few seconds, not four a second. Any other refusal or close, and a connection that breaks or gets no answer,
  ends the row and backs off as before; a `not_leader` does not raise the back off's attempt count. The replica that
  does not lead has reserved nothing for the worker, so the same connect, sent again, is the same request.
- **n8n's HTTP requests answered `not_leader`.** The requests the RPA node and the RPA Queue Trigger send on the
  service listener (the work queue routes, the review list, the machine list, the credential tests) and the node's
  audit events through RPA Control or RPA Queue follow a rule of the same kind, only on `503` `not_leader`: the first twelve of a
  row are sent again on a new connection after the same 250 ms plus a random part of up to half of that, without
  waiting for `Retry-After`, and from the thirteenth by the leader backoff below, with the `Retry-After` as its floor.
  Twelve, not four: such a request has 15 seconds in all, and each new connection is an even chance, so twelve quick
  tries (under 5 seconds) and then the leader backoff leave under one request in 100,000 without a leader. Any other
  answer ends the row, and a `not_leader` does not raise the attempt count of any other back off. A request gives up
  15 seconds after its first try. The trigger's claim loop and the audit route do not: after a minute of nothing but
  `not_leader` they ask every 30 to 45 seconds until another answer comes. The audit route, which reads no body, takes
  any `503` from the service as `not_leader`. With two replicas behind a load balancer that spreads new connections,
  about half of the first tries reach the replica that does not lead and are sent again within a fraction of a second.
  That replica answers before it reads anything, or after a rollback, so the same request, sent again, is the same
  request.
- Back off: wait a random time between 0 and min(60 s, 1 s × 2^attempt), whole milliseconds rounded down, attempt
  counting from 0. The attempt count starts again only after a machine leg stayed authenticated (after `welcome`) for
  **60 seconds**, so a service that closes right after `welcome` backs the machine off.
- **The leader backoff**, the one wait for "the leader is somewhere else": a random time between 0 and min(5 s,
  0.5 s × 2^attempt), whole milliseconds rounded down, attempt counting from 0, and at least the `Retry-After` when
  there is one (no random part is added to it). A worker's resume waits by it (see [Resuming](#resuming)), so do a
  worker's connect from the fifth `not_leader` in a row and n8n's HTTP requests from the thirteenth (above), and so does a machine leg refused with `503` `not_leader`, or closed with 1012 and `not_leader` (or 1012 without a reason the
  table knows): that try counts in the leader backoff's own attempts and does not raise the back off's attempt count.
  The leader backoff holds only while less than **60 seconds** have passed since the first `not_leader` of an unbroken
  row; a `welcome`, any other refusal or close, and a connection that breaks or gets no answer end the row, and the
  next row starts the leader backoff at attempt 0 again. From 60 seconds into a row, the back off goes on with its
  attempt count as the row found it. Two replicas hand the lease over in seconds, so a rolling update (two handovers
  less than a minute apart) keeps a machine away for seconds, not for a back off that grew with each handover.
- P: wait 60 seconds plus a random part of up to half of it (60 s × [1, 1.5), whole milliseconds rounded down), so a
  fleet refused together (a proxy restarted with a bad setting) does not dial again in the same second every minute.
  L: the same with 60 minutes (60 min × [1, 1.5)).
- A `Retry-After` counts on any refusal, read as at most 3,600 seconds (the leader backoff takes it as its floor, as
  above). When it is longer than the wait the back off, P or L gives, it decides: the wait is then a random time from
  it up to 1.5 times it (whole milliseconds rounded down), so a fleet told to wait the same time does not come back in
  the same instant. So no answer of any kind keeps
  a machine away for 90 minutes or longer: L and the longest `Retry-After` both end just before.
- Every random part comes from one random number r per wait, 0 ≤ r < 1: the wait is base + floor(r × half the base),
  so 1.5 times the base is never reached. Where a `Retry-After` decides, the same r makes its random part.
- A machine's first connection attempt after its process starts waits a random time between 0 and **5 seconds**, so
  machines that start together (the power returns, an update restarts them all) do not dial together.
- A worker that had its `ready` treats any close it did not send itself as "outcome unknown": it does not connect
  again by itself, whatever the close (also 1012), because a write may have gone out. The one exception is a
  `runner_busy` refusal of `run.begin` that the runner gave before the worker sent any step: the worker sends
  `run.begin` again on the same connection, once a second for up to 10 seconds, and if the runner is still busy it
  closes with 4423 itself and connects again.

## Secrets

Every secret RPA Control issues is a type prefix followed by 32 random bytes in base64url without padding, 50
characters in all:

| Secret | Prefix | Used as |
|---|---|---|
| Enrollment token | `rpa_et_` | `token` in `POST /v1/enroll` |
| Client key | `rpa_ck_` | `Authorization: Bearer` on the worker leg and the work queue API |
| Emergency admin key | `rpa_ak_` | `Authorization: Bearer` on the admin API, for when single sign-on is not available |
| Web console session | `rpa_cs_` | The session cookie of RPA Control's admin web page |
| Channel secret | `rpa_ch_` | Given to worker and machine when RPA Control opens a resumable channel; the worker shows it to resume ([Resumable data channel](#resumable-data-channel)). RPA Control never stores it. |

A secret of one type is never accepted in the place of another: a client key offered as an enrollment token is
refused as malformed and never looked up. The prefix also lets secret scanners recognise a leaked secret.

RPA Control stores only the SHA-256 of the whole secret (prefix included) as 64 lowercase hex digits, and compares
hashes in constant time. A secret is shown once, when it is made. RPA Control never logs an `Authorization` header,
the decoded `X-RPA-Run`, an enrollment token, or a queue item's payload, result or error text.

## Signatures

A machine holds an ECDSA P-256 key. On Windows it lives in the machine key store and cannot be exported. The machine
signs the UTF-8 bytes of a short text with ECDSA over SHA-256. The text is the protocol name, a purpose, the audience
and the purpose's other fields, one per line, joined by a single line feed (`\n`) with no line feed at the end. No
field can contain a line feed, so a text made for one purpose can never read as a text for another.

| Purpose | Text | Signed when |
|---|---|---|
| `machine` | `rpa-control/1` `machine` *audience* *machine id* *nonce* | Answering the challenge on the machine leg |
| `data` | `rpa-control/1` `data` *audience* *machine id* *channel id* *nonce* | Opening a data channel (the nonce of the `open`) |
| `enroll` | `rpa-control/1` `enroll` *audience* *name* *public key* *token hash* | Enrolling: made with the new key |
| `enroll-current-key` | `rpa-control/1` `enroll-current-key` *audience* *name* *public key* *token hash* | Moving an enrolled name to a new key: made with the key the name has now |

The **audience** is the host and port the machine dialled, taken from RPA Control's public URL in the machine's own
connection settings (never from anything a server sent). It is read from the URL as text, not with a runtime's URL
parser, so all implementations derive the same audience:

- The scheme is `https` or `wss`; `http` and `ws` only for `localhost` and `127.0.0.1`.
- The host is as written, in lower case, with one trailing dot removed: letters, digits, hyphens and dots (an
  international name in its punycode form, `xn--…`), or an IPv4 address as four decimal numbers from 0 to 255
  without leading zeros.
- The audience is signed, so it must be the host the machine connects to. A URL parser reads a name whose last label
  is a number as an IPv4 address (`0x7f000001` and `10.0.0.0x1` are addresses, `0x` alone is `0.0.0.0`), so such a
  name is refused: a host that is not four decimal numbers and whose last label is all digits, or `0x` or `0X`
  followed by nothing but hex digits. `host.0xg` is a name and is accepted.
- The port is always written: the URL's port (no leading zero), else 443 for `https` and `wss` and 80 for `http` and
  `ws`. `https://RPA.Example.com/` gives `rpa.example.com:443`.
- Refused, with a message that says to give RPA Control a host name: an IPv6 literal (`[2001:db8::1]`), a user name or
  password, a backslash, white space or a control character, a percent sign in the host, a URL without `//`, a host
  with an underscore, and any other scheme.

RPA Control checks the audience against the public host names and ports it is configured with, never against the
request's `Host` header, and refuses to start without that setting. So a signature made for one RPA Control is useless
to another deployment with another public host name: an address that only looks like the service gets a signature its
owner cannot use anywhere else.

For example, the text a machine signs on the machine leg is:

```
rpa-control/1
machine
rpa.example.com:443
i8AdfsWD1_s4V5Rk6lEhRg
aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2
```

The *token hash* is the SHA-256 of the enrollment token as RPA Control stores it, so the service can check the proof
against the token row it found, and the proof is bound to that one token.

A nonce belongs to one connection (or one `open`) and is accepted once. RPA Control keys that on the nonce or the
channel id, never on the signature's bytes: an ECDSA signature can be rewritten into a second valid one, (r, n − s),
without the key, and all three implementations accept both forms.

## Machine leg

`GET /v1/machine`, upgraded to a WebSocket. The machine sends no credential with the upgrade; it authenticates inside.
Before `welcome` the only message a machine may send is one `auth`: any other message, also one of a type RPA Control
does not know, closes the leg with `invalid_message`. Both sides enforce the 4,096-byte limit before authentication
on each frame's declared length, before they buffer anything: RPA Control on what the machine sends, the machine on
the `challenge`, the `welcome` and anything else that comes before the `welcome`.

A machine gives up a connection attempt whose upgrade got no answer within **60 seconds** of the dial, and closes a
connection on which no `welcome` arrived within **30 seconds** of the upgrade (pings and other messages do not extend
this); after either it backs off and connects again. The 60 seconds cover the whole answer: a `101`, or a refusal with
the whole of its body (up to 64 KiB) read, so a refusal whose body trickles in is no answer when they end. A refusal
that breaks off before its body ends (the connection drops, or fails) is no answer at once. The same holds for the
upgrade of a data channel.

1. RPA Control sends `challenge`.
2. The machine answers `auth` within **10 seconds** of the challenge being sent (else the connection closes with
   `auth_timeout`).
3. RPA Control looks up the machine id and checks the signature against the machine's registered public key. If either
   fails, it closes with `unauthorized`. Only when the signature verifies does it look at the machine's status: a
   `pending` machine closes with `machine_pending`, a `revoked` one (or one whose key was revoked under another name)
   with `machine_revoked`, a `released` one with `machine_released`. So nobody without the machine's key learns anything about it.
4. If the machine id has another connection, RPA Control pings that one. Without an answer within **5 seconds** it
   closes the old connection and keeps the new one; otherwise it closes the new one with `machine_duplicate` and
   records the event `machine.duplicate`.
5. RPA Control sends `welcome`. The machine sends a heartbeat at once, then **20 seconds** after the last heartbeat it
   sent, and also as soon as it becomes busy or free or opens or closes a channel, but never sooner than **1 second**
   after the last one (a change within that second goes with the next heartbeat). RPA Control offers a machine for
   runs only after its first heartbeat.

**Liveness.** RPA Control sends a WebSocket ping on every machine leg every 20 seconds. A machine that received nothing
(ping or message) for **60 seconds** closes the leg and connects again. RPA Control counts a machine offline when no
heartbeat came for 60 seconds by its own clock, and then closes its leg. After authentication a machine sends at most
**30** control messages in any 20 seconds; more closes the leg with `rate_limited`.

Messages from RPA Control to the machine:

| `type` | Fields | Meaning |
|---|---|---|
| `challenge` | `protocol`: `"rpa-control/1"`; `nonce` | Sign this. |
| `welcome` | `machineId`, `name`, `pool`, `features` (optional) | You are authenticated. |
| `open` | `channel` (channel id), `nonce` | Open a data channel for this id within 10 seconds, signing this nonce. |
| `resume` | `channel`, `nonce` | Open this resumable channel again, signing this nonce ([Resumable data channel](#resumable-data-channel)). Sent only for a channel opened with `resumable-channel`; a machine without that feature ignores it. |
| `revoked` | none | The machine was revoked. RPA Control sends nothing after it; the machine closes the connection itself with 1000 and is parked. A service that closes first uses 4410 `machine_revoked`, which the machine reads the same way. |

Messages from the machine to RPA Control:

| `type` | Fields | Meaning |
|---|---|---|
| `auth` | `machineId`, `signature` (purpose `machine`) | The answer to the challenge. Only before authentication. |
| `heartbeat` | `version`, `protocol`, `mode`, `session`, `busy`, `channel` (optional), `policyHash`, `features` (optional) | The machine's state. Only after authentication. |

A known type in the wrong place (`auth` after authentication, `heartbeat` before it) is `invalid_message`.

Heartbeat fields:

| Field | Value |
|---|---|
| `version` | The RPA Supervisor's version. |
| `protocol` | `"rpa-control/1"` |
| `mode` | How the bot user signs in: `unattended` (the RPA Supervisor signs the user in for each run), `autoSignIn` (Windows signs the user in at start), or `signedIn` (someone signs the user in). |
| `session` | The bot user's Windows session: `active`, `disconnected`, `signedOut` (none), or `other`. |
| `busy` | `true` while the runner holds a run. |
| `channel` | The data channel the machine holds, if any. This is a claim, not a record: RPA Control routes by its own record. A channel RPA Control opened for that machine on this leg counts, whether it is still open or already closed (a heartbeat can cross the close); only a channel it never opened for that machine closes the leg with `invalid_message`. A resumable channel RPA Control keeps a record of for that machine counts on any leg ([Resumable data channel](#resumable-data-channel)). |
| `policyHash` | SHA-256 of the machine's local runner policy file, so a change of the machine's policy is visible. |
| `features` | Optional: see [Conventions](#conventions). |

Example:

```json
{
  "type": "heartbeat", "version": "0.3.0", "protocol": "rpa-control/1", "mode": "unattended", "session": "active",
  "busy": true, "channel": "8ab10da91324e43d5eb22c2e78e3b918",
  "policyHash": "57ccec5e5c18d08dc1f94b16a500d29307748a022709cf0291bc368b5f01178b"
}
```

### Order of messages on the machine leg

The machine:

- accepts one `challenge`, before it sends `auth`. A second challenge, or one after `welcome`, closes the leg with
  `invalid_message`, as does a `welcome` naming another machine id, any message that does not parse, and any binary
  message.
- counts a `welcome` only after it sent `auth`; a second `welcome` is ignored.
- acts on `open` only when welcomed and holding no channel or channel being opened; otherwise it ignores it (RPA
  Control's 10 second rule then frees the reservation). It opens at most one data channel per `open` (a channel id it
  has tried before, on this leg or an earlier one, is ignored; it remembers at least the last **1,024**, across legs
  and minutes) and tries at most **10** data channels in any minute.
- on `revoked`, or a close that says revoked or released, after it sent its `auth` on that connection: closes the leg
  (on `revoked`, with 1000) and is parked (L). Before its `auth` it ignores such a message (anyone on the path could
  send it), and a close then is P.
- ignores `resume` unless it holds that channel for resume ([Resumable data channel](#resumable-data-channel)), and
  ignores a message of a type it does not know.
- ends a run when its data channel closes, and closes every data channel when the machine leg closes.

RPA Control:

- sends `challenge` first, `welcome` only after a valid `auth`, and `open` only to a welcomed machine that it counts
  free; closes the leg with `invalid_message` on any message before `welcome` other than one `auth`, and ignores a
  message of a type it does not know after it.
- reserves a machine from its `open` until that channel closes; a heartbeat that still says free does not release it.
- when a machine does not open the data channel within 10 seconds of `open`, skips that machine until a heartbeat
  arrives after that, and offers the waiting worker the next machine.

### Closes a machine sends itself

Besides an error code's close code (`invalid_message`, `too_large`) and the frame rules' 1002 and 1007, a machine
closes its leg for reasons of its own with these codes. RPA Control never decides anything on them, and the machine
never decides on a close it sent itself: after each it backs off and connects again, except after `revoked`, when it
is parked.

| Close | When | Name in `constants.json` (`machineCloses`) |
|---|---|---|
| 1001 | It received nothing (ping or message) for 60 seconds. | `silence` |
| 1001 | No `welcome` arrived within 30 seconds of the upgrade. | `welcomeTimeout` |
| 1001 | The machine's service stops. | `shutdown` |
| 1011 | It could not sign the challenge (its key is not usable). | `signingFailed` |
| 1000 | After a `revoked` message on a connection where it had sent its `auth`; it is then parked. | `afterRevoked` |

## Data channel

`GET /v1/data/<channel id>`, upgraded to a WebSocket, opened by the machine after an `open` with:

```
Authorization: RPA-Signature <machine id> <signature>
```

The signature has purpose `data` over the audience, the machine id, the channel id and the nonce of that `open`. RPA
Control accepts it once, within 10 seconds of the `open`, from the machine it sent the `open` to. The path is exactly
`/v1/data/` and the channel id, with no query and nothing after it: another path gets `400` `invalid_message`; a
missing, malformed or wrong `Authorization` gets `401` `unauthorized`.

**Opening it again.** The data channel is a connection of its own, so with two replicas behind a load balancer it can
reach the replica that does not lead even when the machine leg reached the leader. A machine whose open (after `open`,
or after `resume`) is answered `503` `not_leader` opens it again by the rule for one-shot requests in
[Reconnecting](#errors): on a new connection, with the same `Authorization`, 250 ms plus a random part later, while
the next attempt starts within the 10 seconds of the `open` (or of the `resume`).

On the channel, RPA Control passes every message between the worker and the machine unchanged, text or binary, each
up to **72 MiB** (the size the engine accepts for one runner answer: a 50 MiB file in base64, plus room). It relays
them frame by frame with back pressure (it reads from one side only as fast as the other side takes the frames) and
never holds a whole message in memory; a WebSocket library that assembles whole messages cannot do this. A channel
serves one run; when either side closes it, RPA Control closes the other side with 1001.

## Worker leg

`GET /v1/connect?<query>`, upgraded to a WebSocket.

**Query.** Exactly one of `machine=<name>` or `pool=<name>`, and optionally `waitMs=<0 to 3600000>` (default 300000;
a whole number without leading zeros). Values are sent as they are: none of them contains a character that would need
percent-encoding, and RPA Control does not decode them. A parameter this version does not know is ignored, with or
without `=`; a known one given twice, or without `=`, is refused. `resume=<channel id>` resumes a channel with the
channel secret and the same client key ([Resumable data channel](#resumable-data-channel)); a service without that
feature refuses it with `400` `invalid_message`.

**Headers.**

| Header | Value |
|---|---|
| `Authorization` | `Bearer rpa_ck_…`: the client key, `Bearer` as written here, exactly one space. |
| `X-RPA-Policy-Hash` | Optional: SHA-256 of the RPA policy the worker's n8n instance runs with (the policy file its administrator set for every workflow). With `RPA_CONTROL_REQUIRE_POLICY=1` (a setting of RPA Control, off by default) a request without it is refused with `policy_invalid`. A value that is sent must be 64 lowercase hex digits, or the request is refused with `400` `invalid_message`; RPA Control does not check it against any policy. |
| `X-RPA-Run` | The run metadata: a JSON object, UTF-8, in base64url without padding, at most 4,096 characters. |

**Run metadata.** RPA Control writes it into the audit record of every channel, whatever the workflow's RPA node is
set to log itself:

| Field | Value |
|---|---|
| `workflowId` | The n8n workflow id (1 to 64 of `A-Z a-z 0-9 _ -`). |
| `executionId` | The n8n execution id (same format). |
| `mode` | `run`, `repair` (AI repair exploring), `proof` (a repair's proof run), `import` (a replay before approval) or `try` (a coding agent's try). An open enumeration. |
| `bot` | Optional: the step set's name, 1 to 200 characters (UTF-16 code units), none of them a control, invisible or direction character: U+0000 to U+001F, U+007F to U+009F, U+00AD, U+061C, U+180E, U+200B to U+200F, U+2028 to U+202E, U+2060 to U+206F, U+FEFF. |
| `version` | Optional: the step set's version, a JSON number with a whole value from 1 to 2,147,483,647 (`3.0` reads as 3). |
| `hash` | The step document's hash, as the step signing scheme defines it ([Signing and approval](security.md#signing-and-approval)). |
| `keyFingerprint` | Optional: SHA-256 of the SubjectPublicKeyInfo DER of the public key that signed the steps, lowercase hex. A fingerprint, not a key id, because a key id is a label anyone can type. |

The run metadata and the policy hash are **declared, not verified**: they are what the worker says. No decision about
scope, machine or policy depends on them; the audit record keeps them as declared, next to the id of the client key
that authenticated.

**Checks, in order.** A replica that does not lead answers `503` `not_leader` before it looks at the key. RPA Control
then looks the client key up before it parses or decodes anything else of the request, so a caller without a valid
key learns nothing about the rest (`401` `unauthorized`). Then: an audit key or a read-only key (`403` `forbidden`),
the per-key caps (`429` `rate_limited`), the query and
headers (`400` `invalid_message`, also for `resume`, which a service that does not support resuming refuses), the
policy hash when required (`403` `policy_invalid`), the key's scope (`403` `forbidden`, also for a machine or pool
that does not exist), a revoked machine asked for by name (`410` `machine_revoked`), and with `waitMs=0` a free
machine (`409` `no_free_machine`).

**Waiting.** When the request passes, RPA Control answers `101 Switching Protocols` at once, with no headers of this
protocol, and sends the worker a WebSocket ping every 20 seconds while it waits. A load balancer in front of RPA Control
sees traffic on the connection, so it does not cut it as idle.

**Ready.** When the machine has opened the data channel, RPA Control sends exactly one control message, as the first
text message on the connection:

| `type` | Fields | Meaning |
|---|---|---|
| `ready` | `machine` (the machine's name), `channel` (channel id), `features` (optional: the machine's) | From the next message on, the connection is the pass-through to the runner. |

When no machine is free within `waitMs`, RPA Control closes the connection with close code 4503 and reason
`no_free_machine`; when the wait ends for another reason (the machine asked for by name is revoked, the replica stops
leading), with that code's close code.

**Choosing a machine.** For a pool, RPA Control keeps the waiting workers in order (first come, first served) and
picks an online machine whose heartbeat says it is not busy and that holds no channel; offline and pending machines
are skipped. Of the free machines, it picks the one whose last channel ended longest ago (an `open` that came to
nothing counts as a channel that ended; a machine that has had no channel yet comes first), so a machine whose runs
fail at once does not draw most of the runs while other machines are free.

- A waiter whose connection closed is removed before any `open` is sent for it.
- An `open` the machine does not answer within 10 seconds puts the waiter back at the head of the line.
- After a replica stops leading, a waiting worker connects again (to the new leader) and is at the back of the line.

### Order of messages on the worker leg

- The worker receives pings while it waits, then `ready`, then the pass-through. Before `ready`, a text message that
  does not parse closes the connection with `invalid_message`; one of a type the worker does not know is ignored.
- The runner of a machine that just ended a run is still closing that run's apps for up to about 3 seconds. A
  `run.begin` that comes meanwhile waits for it, so the next run starts on that machine as soon as it can.
- When the runner refuses `run.begin` as busy, the worker sends it again on the same connection, once a second for up
  to 10 seconds, and so keeps the machine and its place. If the runner is still busy, the worker closes the connection
  with close code 4423 and reason `runner_busy`, and connects again, at the back of the line. RPA Control does not offer
  that machine again until its next heartbeat. A `run.begin` the runner refused holds nothing on the machine: its next
  heartbeat says it is free once the connection has closed.
- When the data channel closes, RPA Control closes the worker's connection with 1001, and the other way round. A
  worker treats any close after `ready` that it did not send itself as "outcome unknown" (see
  [Reconnecting](#errors)).

## Machine list

`GET /v1/machines` on the service listener, with `Authorization: Bearer rpa_ck_…` (the client key; never the admin key).
It answers `200` with the machines of the pools the key may use, and no others (pool names compare without ASCII
case); a key that holds queues only gets an empty list. It is how the RPA node's List Machines reads RPA Control.

RPA Queue has no machine list. It answers this path as a path that never existed (`404` `not_found`), before it reads
anything of the request. RPA Control answers it without a key with `401` `unauthorized`, or `503` `not_leader` on a
replica that does not lead.

```json
{ "machines": [ { "name": "win-01", "pool": "finance", "status": "active", "version": "0.3.0", "online": true,
                  "busy": false, "lastSeen": "2026-12-02T09:30:00.000Z", "policyHash": "<64 hex digits>" } ] }
```

| Field | Value |
|---|---|
| `name`, `pool` | As enrolled. |
| `status` | `pending`, `active` or `revoked` (a released machine is shown as `released`). |
| `version` | The connector's version, as its last heartbeat said, else as last stored; `null` when never seen. |
| `online` | A heartbeat arrived within the offline time. Only the replica that holds the machine's connection knows it. |
| `busy` | A run is in progress on the machine, or RPA Control reserved it for a channel. Never true for an offline machine. |
| `lastSeen` | The `time` of the latest heartbeat; `null` when never seen. |
| `policyHash` | The policy hash of the machine's last heartbeat. Declared, not verified. Absent when the machine sent none. |

The answer holds no machine id, key, token or address, and nothing of another pool. The key is looked up before
anything else of the request is read: a missing, malformed, unknown, expired or revoked key is `401` `unauthorized`.
A database that does not answer is `500` `internal_error`.

## Pool capacity

`GET /v1/pools` on the service listener, with `Authorization: Bearer rpa_ck_…` (the client key; never the admin key).
It answers `200` with the capacity of the pools the key may use now, and nothing of any other pool: for a tool that
powers machines on when runs wait and off when machines are idle. The fields and their meaning are those of the admin
API's pool list (`GET /v1/admin/pools`, `control pools`). A pool is listed when it has a machine pending or active, or
a run waiting, so the list has at most one entry for each pool the key names (at most 64). A key with queues only gets
an empty list, and an audit key `403` `forbidden`. The replica that leads answers it; another answers `503`
`not_leader`, and the caller asks again.

```json
{ "readOnly": true,
  "pools": [ { "pool": "finance", "active": 4, "online": 3, "free": 0, "runsWaiting": 5,
               "runsWaitingForMachine": 2, "longestWaitMs": 125000 } ] }
```

| Field | Value |
|---|---|
| `readOnly` | Next to `pools`: `true` when the key that asked is a read-only key, `false` for any other client key. Both get the same pools. |
| `pool` | The pool's name, as a machine of it enrolled. Names compare without ASCII case. |
| `active` | Its machines with the status `active`, online or not. |
| `online`, `free` | Its machines online now, and those of them free (not busy and not reserved for a run). |
| `runsWaiting` | Runs waiting now for one of its machines; `runsWaitingForMachine` of them asked for one machine by name. |
| `longestWaitMs` | How long the run that has waited longest has waited, in milliseconds; `null` when none waits. |

**A read-only key** (`control key create --read-only --pools …`) is made for such a tool: it may call
`GET /v1/pools` and `GET /v1/machines` for its pools, and every other request of RPA Control refuses it with `403`
`forbidden` (the worker leg, the audit intake). It names pools and no queue, is never
an audit key, and what it reads never changes after it is made. The tool sends the part of the key before the `@`.
The pools a key reads come from the stored key, never from the request. The answer holds no machine id, key, token or
address. The key is looked up before anything else of the request is read: a missing, malformed, unknown, expired or
revoked key is `401` `unauthorized`. RPA Queue takes a read-only key only: when the answer's `readOnly` is not `true`
it hands out nothing to the pool and says why.

## Enrollment

`POST /v1/enroll`, a JSON body:

| Field | Value |
|---|---|
| `token` | The enrollment token (`rpa_et_…`). |
| `name` | The machine's name. |
| `publicKey` | The machine's new public key. |
| `proof` | Signature with purpose `enroll`, made with the new key. |
| `currentKeyProof` | Optional: signature with purpose `enroll-current-key`, made with the key the name is enrolled with now, to move an enrolled name to a new key. |

In one transaction RPA Control checks the token's hash, expiry and remaining uses, uses one, and adds the machine; an
answer `503` `not_leader` comes before any of that, or after it was rolled back, and a machine sends the same request
again by the rule for one-shot requests in [Reconnecting](#errors). A
token is used at most **500** times and lives at most **168 hours**; so a captured request can be replayed only while
its token is valid. The rules:

- A name that is already enrolled is refused with `name_taken`, unless the request carries the name's current key (the
  same `publicKey`, or a `currentKeyProof`).
- A request that repeats an enrolled name and public key returns the same machine id and status, and uses one token
  use.
- A move to a new key (`currentKeyProof`) keeps the machine id, never makes a status `active`, and answers `pending`
  when admins approve new machines.
- A key belongs to one name: a request for another name with a key that a `pending` or `active` machine holds, or a
  move to such a key, is refused with `name_taken`. A released name holds no key.
- A revoked key is never accepted again, under any name: not by enrollment (`machine_revoked`), and not on the machine
  leg. The name of a revoked machine answers `name_taken` until an admin releases it; a released name goes to the
  first valid enrollment with a token of the same pool.
- Every enrollment of an existing name is recorded in the audit log.

The answer is `200`:

| Field | Value |
|---|---|
| `machineId` | The machine id. The machine keeps it with its connection settings. |
| `name` | The machine's name. |
| `pool` | The pool, which comes from the token. |
| `status` | `active`, or `pending` when an admin must approve new machines. An open enumeration: any other value counts as not active. |

## Connections RPA Control accepts

- **Client address.** The per-address limits count the connection's own address, or, when the connection comes from
  one of the **trusted proxies** (a setting of RPA Control: the addresses of the load balancers in front of it), the
  client address that proxy reports. IPv6 addresses count by their
  /64. At most **64** machine-leg connections from one address and **4,096** from all addresses together
  (`maxUnauthenticatedTotal`, fixed) may be open without having authenticated; the next gets `429`
  `too_many_connections` with `Retry-After: 1`.
- **Refused credentials.** RPA Control and RPA Queue count, per client address, the requests they refused for a
  credential that is not valid: a client key, an enrollment token, a console session cookie, or a health or metrics
  token. A request without a credential is not counted, and neither is one whose credential is valid. After **100** in
  a minute, the address gets `429` `rate_limited` with `Retry-After` until that minute ends, before its credential is
  looked up. A credential the replica accepted in the last 10 minutes is still served from that address, so a valid
  key keeps working from an address it shares (a NAT). The counts are each replica's own, in memory. `/healthz` and
  `/metrics` check their token in memory and are not limited. Beyond these two, the service listener has no
  per-address limit; as a whole it holds at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` (in RPA Queue `RPA_QUEUE_SERVICE_MAX_CONNECTIONS`)
  connections (8,192 by default).
- **Room for runs and short requests.** Machine legs hold at most three quarters of those connections (**6,144** by
  default), so that runs always have room: the next machine leg gets `429` `too_many_connections` with
  `Retry-After: 1`, and the machine waits and connects again as for any `429`. The last connections, **64** (an eighth
  of the setting when that is less), are kept for short requests such as an enrollment, an add or a complete: while the
  others are in use, a new upgrade of any kind (a machine leg, a worker's connect, a data channel) gets `429`
  `too_many_connections` with `Retry-After: 1`, and in RPA Queue a work queue claim that finds no item gets `429`
  `rate_limited` with `Retry-After: 1` at once instead of waiting; a claim that finds items gets them.
- **Caps per client key.** A client key has caps on the connects waiting at once, the data channels open at once and,
  in RPA Queue, the work queue claims waiting at once (100, peeks not counted); over a cap, `429` `rate_limited` with `Retry-After`.
- **No caching.** RPA Control answers every request of this protocol with `Cache-Control: no-store`, refusals
  included. The machine leg's upgrade is the same request for every machine and carries no credential, and some
  refusals (a `410`, a `404`) may be kept by a cache by default: a cache on the path that kept one would give it to
  every machine behind it.

## Work queues

A workflow adds items to a named queue; a claimer (the RPA Queue Trigger, or any client with a client key) claims
items, each under a lock that runs out, and completes each one as done or as a failure. RPA Queue serves these routes
and the review list, and RPA Control has none of them ([Without the machine side](#without-the-machine-side)). In this
section, "the service" is RPA Queue. Five routes, each a `POST` with
`Authorization: Bearer rpa_ck_…` and a JSON body, and the read of one item, a `GET` with the same header, all served by
the replica that leads (the other answers `503` `not_leader`):

| Route | What it does |
|---|---|
| `/v1/queues/<queue>/items` | Adds 1 to 100 items. |
| `/v1/queues/<queue>/next` | Claims items, waiting for one up to 25 seconds (a long poll). |
| `/v1/items/<id>/complete` | Completes a claimed item: done, a business failure or a system failure. |
| `/v1/items/<id>/extend` | Lengthens a claimed item's lock. |
| `/v1/items/<id>/defer` | Gives a claimed item back, not to be claimed before a time. |
| `GET /v1/items/<id>`, `GET /v1/queues/<queue>/items?reference=<text>` | Reads one item as it is now, by its id or by its reference ([Reading one item](#reading-one-item)). |

The queue is a name (format above) and the id 1 to 64 of `A-Z a-z 0-9 _ -`; both are taken as written and never
percent-decoded, and a queue name is compared without ASCII case like machine and pool names.

**Which queues a key reaches.** A client key reaches the queues its list of queues names, as it reaches the pools its
list of pools names; there is no key for "all queues". A queue the key does not name and a queue that does not exist
get the same answer, `403` `forbidden`. On the three item routes, an item of a queue the key does not name gets
`409` `lock_lost`, as an unknown id does. Read by its id, an item of a queue the key does not name gets `404`
`not_found`, as an unknown id does.

**Never put a secret in a payload.** The service stores a payload as given, hands it to every claimer and shows it to
an admin who reads the item. Put the name of an n8n credential in it, never the secret.

**What is never recorded.** No audit event, log line or metric holds a payload, a result or an error text. The error
text is kept only in the item's own field (at most 8,192 characters). Events name the item's id, its queue, its
reference and its status.

### Adding items

`POST /v1/queues/<queue>/items`. The body, at most 16 MiB in all:

| Field | Value |
|---|---|
| `items` | A list of 1 to 100 items, each an object with the fields below. A refusal names the field as `items.<index>.<field>`, for example `items.0.payload`. |
| `reference` | Optional: the item's own key, such as an invoice number: 1 to 256 characters (counted in code points), with no control character (U+0000 to U+001F, U+007F to U+009F) and no U+2028 or U+2029. Unique in the queue and compared exactly. |
| `payload` | A JSON object, at most 262,144 bytes of UTF-8 as compact JSON text (as `JSON.stringify` writes it, without spaces), with no U+0000 in any string or name (PostgreSQL stores none). |
| `priority` | Optional: 0 (the default) to 100. A higher priority is claimed sooner; within a priority, the oldest first. |
| `deferUntil` | Optional: a time before which the item is not claimed, at most 30 days ahead of the service's clock (a later one is `400` `invalid_message` at `items.<index>.deferUntil`). A time that has passed adds the item as ready. |

One add is one transaction: every item is added or skipped, or, on a refusal, none. An item whose `reference` the
queue holds already, or an earlier item of the same add holds, is **skipped** and reported, never added twice. The
answer is `200`:

| Field | Value |
|---|---|
| `added` | A list of `{ "index", "id" }`: each added item's place in the request (0 to 99) and its new id. |
| `skipped` | A list of `{ "index", "reference", "id" }`: each skipped item's place, its reference and the id of the item that holds that reference. |

**Use a reference.** An add without references that is sent again after its answer was lost (a timeout, a dropped
connection) can add its items a second time: nothing tells the two adds apart. With a reference, the second add skips
the items the first one added and reports their ids.

**A reference is not private.** It is shown to everyone who may sign in to the service's console, whatever their
role, and written to audit events and log lines. Use a business id such as an invoice or order number: never a secret,
and never personal data such as a person's name or email address.

A reference stays taken as long as its item is kept: the service deletes items that are `done` or `failed` after the
queue's retention time (30 days by default), and keeps items in `review` until an admin resolves them.

### Claiming items

`POST /v1/queues/<queue>/next`. The body:

| Field | Value |
|---|---|
| `max` | How many items to claim at most, 1 to 50. |
| `waitMs` | How long to wait for an item, 0 to 25,000. |
| `lockSeconds` | How long the worker asks each claimed item to stay locked, 30 to 3,600. The service grants at most the queue's own lock setting, so a granted value always parses. |
| `watcher` | A stable id of the claimer, 1 to 128 of `A-Z a-z 0-9 _ . : -`, for example the workflow id and the trigger node's id. |
| `limit` | How many items this client key and `watcher` may have in progress together, 1 to 100: the queue trigger node's setting for how many items run at once. |
| `peek` | Optional: `true` reads items without claiming them (a manual test in the editor); see **Peek** below. |

The service answers at once when items are ready; otherwise it holds the request for up to `waitMs` and then answers
`200 {"items": []}`. It counts the items of this client key and `watcher` that are `in_progress` and hands out at most
`limit` minus that count, so the caller keeps no count of its own; two claims of one watcher at the same time are
counted one after the other, so together they never pass `limit`. `limit` caps the caller's own items; it is not a
fairness rule between workflows. This is plain HTTP long polling: there is no queue WebSocket.

**Claims waiting per key.** A client key holds at most **100** claims waiting at once; the next gets `429`
`rate_limited` with `Retry-After: 1`. A published queue trigger keeps one claim waiting, so one client key serves about
100 published queue triggers; give more triggers another key. A claim that finds no item while the service keeps its
last connections for short requests ([Connections RPA Control accepts](#connections-rpa-control-accepts)) gets the same
answer at once instead of waiting.

**Runs at once (RPA Queue).** In RPA Queue every queue feeds one thing, named when the queue is made: the browser
service (`browser`) or one Windows pool (`pool:<name>`). Each thing fed has a limit on runs at once that a person sets
(`POST /v1/admin/queues` `{name, feeds, limit?}` with the first queue that feeds it, then `POST /v1/admin/feeds`
`{feeds, limit}`, `control feeds set`; `GET /v1/admin/feeds` lists them), shared by every queue that feeds it. A claim
of such a queue hands out at most that limit minus the items in progress across those queues, and at most its own
`limit` minus what its watcher holds; at the limit it waits, or answers `200 {"items": []}` when `waitMs` runs out, as
when nothing is ready. A free place goes to the queue whose next item (by priority, then the oldest) has been ready
longest: since it was added, since the time it was deferred to, or since it became `new` again. Only queues with a
claim waiting that has room take part, and a queue keeps its turn for 3 seconds after its last claim ended, for the
trigger's next poll, so a workflow that is switched off holds no place back. Whatever frees a place (a complete, a
defer, a lock that runs out, a resolve, a raised limit) wakes the waiting claims of every queue of that thing. A lower
limit cancels nothing: claims hand out nothing until fewer are in progress.

**The lock.** A queue's lock setting is the most one claim or extend is granted: **3,600 seconds** (one hour) unless
set otherwise, the most a lock can be. This version has no admin option to change it. A claim asks for the lock it
needs (`lockSeconds`), and a worker that asks for more holds an item longer when it crashes. An item whose work
outlasts its lock goes to review, never back to `new`: one item should be one transaction of under an hour, or extend
its lock before it runs out.

**Peek.** A claim with `peek: true` answers at once, whatever `waitMs` says, with up to `max` items that are `new`
(the next ones a claim would take), without `lockToken`, `lockedUntil` and `lockSeconds`, and changes nothing: no item
is locked and no attempt counted. A peeked item's `attempt` is the attempt its next claim would be. A peek ignores
`waitMs`, `lockSeconds` and `limit` (they must still be valid), is not one of the key's 100 waiting claims and does not
count toward the watcher's `limit`. Each peek is recorded in the audit log with the queue, the `watcher` and the ids
it returned.

The answer is `200` with `items`, a list of at most 50 (checked before any item), at most 16 MiB of UTF-8 in all:

| Field | Value |
|---|---|
| `id` | The item's id, 1 to 64 of `A-Z a-z 0-9 _ -`. |
| `reference` | The item's reference, when it has one. |
| `payload` | The item's payload: the JSON value that was added, not its text byte for byte. An object's names can come back in another order, a number in another spelling of the same value (`1.0` as `1`, `1e2` as `100`), and a name written twice keeps its last value. Checked before `attempt`. |
| `attempt` | Which attempt this is, a whole number from 1 to 2,147,483,647: 1 on its first claim (for a peek: the attempt its next claim would be). |
| `deferrals` | How often the item was deferred, a whole number from 0 to 2,147,483,647. Optional for a client. Checked after `attempt` and before `lockToken`. |
| `lockToken` | 1 to 128 of `A-Z a-z 0-9 _ -`. The claimer sends it back to complete, extend or defer the item. |
| `lockedUntil` | A time. |
| `lockSeconds` | The lock's length the service granted (30 to 3,600). Clients act on this duration, never on their own clock. |

A claimed item has all three of `lockToken`, `lockedUntil` and `lockSeconds`; a peeked one has none of them. A
refusal inside the list names the field as `items.<index>.<field>`.

### Completing, extending and deferring

Each body starts with the `lockToken` the claim gave. `409` `lock_lost` answers a token that is not the item's, an
unknown id, and an item whose lock ran out, with two exceptions for a complete: a repeat (below), and a complete after
the lock ran out ([Statuses](#statuses)).

**The token is kept.** The service keeps an item's lock token after the item is completed, until the item is claimed
again (a new token) or deleted at the end of the queue's retention time.

**A complete can be sent again.** A complete whose answer was lost can be sent again: a repeat with the item's lock
token and the same `outcome`, after the first was applied, answers `200` with the item as it is now and changes nothing
(its `result`, `error` and `submitted` are not compared, and not stored again). A repeat with another `outcome` is `409`
`lock_lost`. So a `200` means the outcome was applied, once. A repeat also gets `lock_lost` once the item was claimed
again (only a system failure with nothing submitted is tried again, so that item is retried either way) or deleted.
Extend and defer have no such repeat: an extend sent again sets the lock from the service's clock again, and a defer
sent again after it was applied gets `lock_lost`.

`POST /v1/items/<id>/complete`:

| Field | Value |
|---|---|
| `lockToken` | The item's lock token. |
| `outcome` | `done`; `business`: a business rule refused the item (final, never tried again); or `system`: something broke. |
| `result` | Optional: a JSON object, at most 262,144 bytes as compact JSON text, with no U+0000. |
| `error` | Optional, with `business` or `system` only: why it failed, at most 8,192 characters (UTF-16 code units; more is `413` `too_large`), with no U+0000. |
| `submitted` | Optional, with `system` only: `true` when a write may have gone out before it broke (a form was sent, a button pressed). The item then goes to `review` and is never tried again by itself. |

`POST /v1/items/<id>/extend`: `lockToken`, and `lockSeconds` (30 to 3,600): the lock now runs that long from RPA
Control's clock, at most the queue's own lock setting.

`POST /v1/items/<id>/defer`: `lockToken`, and `until`, a time 30 seconds to 30 days ahead of the service's clock
(else `400` `invalid_message` at `until`). The item is not claimed before then, and the attempt is given back: its
next claim has the same `attempt` number. Each defer raises the item's `deferrals` by one. A claim, a complete, an
extend and the sweeper keep that count; a resolve to `new` sets it back to 0, so an item a person runs again gets its
whole number of deferrals again (`done` and `failed` keep it).

`maxDeferrals`, optional: a whole number from 1 to 10,000 (`queueLimits.maxDeferrals`; else `400` `invalid_message` at
`maxDeferrals`, checked after `until`). When the item's `deferrals` has reached it already, the service does not defer
the item: it puts it in `review` with the reason `deferred` (nothing ran on its last try), gives the attempt back as a
defer does, keeps the count as it is, and records the audit event `queue.item.review` with `reason: "deferred"` and
`alert: true`, all in one transaction. The answer is the item with `status` `review`. A complete, extend or defer with
the item's lock token is then `lock_lost`. Without `maxDeferrals` a defer always defers. The service has no limit or
setting of its own: the caller names the number.

Each answers `200` with the item as it now is:

| Field | Value |
|---|---|
| `id` | The item's id. |
| `status` | Its status (below). |
| `final` | `true` when the service does nothing more with the item by itself: `done`, `failed` and `review` ([Statuses](#statuses)). For `review` a person decides next, and may send the item back to run. `false` otherwise. A client decides by `final`, also for a status it does not know. Checked after `status`. |
| `attempt` | The attempts it has had, 0 to 2,147,483,647. |
| `deferrals` | How often it was deferred, 0 to 2,147,483,647. Optional for a client, as in a claim. |
| `failureKind` | Optional: `business` or `system`, once it failed, or went to `review` by a failure; `cancelled` once an admin cancelled it while it waited. |
| `lockedUntil`, `lockSeconds` | While `in_progress` (after an extend): when the lock runs out, and its granted length. |
| `deferUntil` | While `deferred`: when it can be claimed again. |

### Statuses

An item's status is one of `new` (ready to claim), `deferred` (its time is still ahead), `in_progress` (claimed, under
a lock), `done`, `failed` and `review` (a person decides). A failed item has a `failureKind`: `business` or `system`, or
`cancelled` when an admin cancelled it while it waited.

| From | What happens | To |
|---|---|---|
| | Added | `new`, or `deferred` with a `deferUntil` ahead |
| `deferred` | Its time comes | `new` |
| `new` or `deferred` | An admin cancels it (`control item cancel`, the admin API) | `failed` (`cancelled`), never handed out |
| `new` | Claimed | `in_progress`, one more attempt |
| `in_progress` | Completed `done` | `done` |
| `in_progress` | Completed `business` | `failed` (`business`) |
| `in_progress` | Completed `system`, nothing submitted | `new` while the queue's attempts (3 by default) are not used up; else `failed` (`system`) |
| `in_progress` | Completed `system`, `submitted: true` | `review` (`system`) |
| `in_progress` | Extended | `in_progress`, with a later `lockedUntil` |
| `in_progress` | Deferred | `deferred`, the attempt given back, one more deferral |
| `in_progress` | Deferred with `maxDeferrals`, its `deferrals` at that number already | `review`, the attempt given back, the count as it was (reason `deferred`) |
| `in_progress` | Its lock runs out with no result | `review`, whatever the attempts, with an audit event saying the lock ran out |
| `review`, after its lock ran out, not completed since | Completed with the item's lock token | as from `in_progress` |
| `review` | An admin resolves it (the console's Queues page, or the admin API) | `new` (its `deferrals` back to 0), `done` or `failed` (a repeat of the claimer's complete, if one was applied, still answers `200` with the item as it is) |

**Review on lock expiry.** An item whose lock runs out never goes back to `new` by itself: nobody reported a result,
so a write may have gone out, and a second run could make it again, or run beside a slow claimer still at work. The
one exception to `lock_lost`: a complete with the item's lock token is accepted for an item in `review` because its
lock ran out (the token shows it is the claimer, and nobody else was handed the item meanwhile). An extend or a defer
of such an item stays `lock_lost`. Only "system failure, nothing submitted" is tried again by itself.

**Final.** `done`, `failed` and `review` are final: the service does nothing more with such an item by itself. Only a
person changes it, by resolving an item in `review`. An item in any other status moves on with no person: a `new` item
is claimed, a `deferred` one becomes `new` when its time comes, and an item `in_progress` is completed or goes to
`review` when its lock runs out. An admin may also cancel a `new` or `deferred` item, which makes it `failed`
(`cancelled`): of a cancel and a claim of the same item, one wins. An item `in_progress` cannot be cancelled. The item answers say which with `final`, so a workflow that tells someone how an item
ended does so when `final` is `true`.

`final: true` for `review` means nothing more happens to the item by itself and a person decides next. The person may
resolve it to `done` or `failed`, or send it back with `new` (`control item resolve <id> --to new`), and the item is
then run and finished later. So `final: true` on a `review` item is not the item's last word. A requester that must
hear of the outcome after that decision reads the item again by its reference later, or is told by the person's
workflow, and does not take `review` as the end.

The service records an audit event when an item fails and when it goes to `review`.

### The review list

`GET /v1/review` on the service listener, with `Authorization: Bearer rpa_ck_…` (the client key; never the admin
key). It answers `200` with the items in `review` of the queues the key names, and no others; a key that names no queue
gets an empty list. A key names a queue with one right, to add and to claim, and this asks for that right. The replica
that leads answers it; another answers `503` `not_leader`, and the node asks again. It is how the RPA node's List Review
Items reads RPA Queue.

```json
{ "items": [ { "queue": "invoices", "id": "42", "reference": "INV-1001", "attempt": 2, "deferrals": 0,
               "reason": "lock_expired", "since": "2026-12-03T09:30:00.000Z" } ],
  "total": 1 }
```

| Field | Value |
|---|---|
| `items` | The items in review, the oldest first (by `since`, then id), at most **100**. |
| `queue`, `id`, `reference` | The item's queue as stored, its id, and its reference when it has one. |
| `attempt` | The attempt the item was on. |
| `deferrals` | How often the item was deferred. |
| `reason` | `submitted`: its claimer completed it as a system failure after a write may have gone out. `deferred`: its claimer's defer found it deferred `maxDeferrals` times already, so nothing ran on its last try. `lock_expired`: its lock ran out with no result. An item that went to review as `lock_expired` reads `submitted` once its claimer reports a system failure after a write. |
| `since` | When the item last changed: when it went to review, or when its claimer reported on it since. |
| `total` | How many items of those queues are in review, listed or not. |

The answer holds no payload, result, error text or lock token. The key is looked up before anything else of the request
is read: a missing, malformed, unknown, expired or revoked key is `401` `unauthorized`, and an audit key or a read-only
key `403` `forbidden`, in the words of the queue routes. An admin decides an item with `POST /v1/admin/items/<id>/resolve` on the
admin API (`control item resolve <id> --to new|done|failed`).

### Reading one item

`GET /v1/items/<id>` or `GET /v1/queues/<queue>/items?reference=<text>` on the service listener, with
`Authorization: Bearer rpa_ck_…` (the client key; never the admin key). It answers `200` with one item of a queue the
key names, as it is now: by the id an add answered, or by the item's reference in that queue. A workflow uses it to
find out what happened to an item it added, so it keeps no record of its own. The replica that leads answers it;
another answers `503` `not_leader`.

The query holds only `reference` (on the queue path, where it is required) and `payload=true`, each at most once.
Escape the reference as `encodeURIComponent` does: percent escapes of its UTF-8 bytes. A `+` stands for a space, as
in a form. Parameter names are taken as written. Any other parameter, a parameter given twice, `payload` with another
value, a percent escape that is not UTF-8, and a reference that is missing or outside the format of an add's
`reference` are `400` `invalid_message`. A path that is neither read is `404` `not_found`.

```json
{ "id": "42", "queue": "invoices", "reference": "INV-1001", "status": "done", "final": true, "attempt": 1,
  "deferrals": 0, "createdAt": "2026-12-03T09:30:00.000Z", "updatedAt": "2026-12-03T09:31:12.000Z",
  "result": { "booked": "B-9" } }
```

| Field | Value |
|---|---|
| `id`, `queue`, `reference` | The item's id, its queue as stored, and its reference when it has one. |
| `status`, `final` | Its status and whether it is final, as in the answer of a complete ([Statuses](#statuses)). |
| `attempt` | The attempts it has had. |
| `deferrals` | How often it was deferred. |
| `failureKind` | `business` or `system`, once it failed, or went to `review` by a failure; `cancelled` once an admin cancelled it while it waited. |
| `reason` | In `review` only: `submitted`, `deferred` or `lock_expired`, as in [The review list](#the-review-list). |
| `createdAt`, `updatedAt` | When it was added, and when it last changed. |
| `lockedUntil` | While `in_progress`: when its lock runs out. |
| `deferUntil` | While `deferred`: when it can be claimed again. |
| `result`, `error` | The result and the error text its claimer gave with its last complete, when it gave them. |
| `payload` | Only with `payload=true`: the item's payload, as a claim hands it out. |

The answer never holds the lock token. Each read with `payload=true` is recorded as the audit event `queue.peek`, with
the queue and the item's id; a read without the payload is not recorded. The key is looked up before anything else of
the request is read, with the answers of the review list: `401` `unauthorized`, and `403` `forbidden` for an audit key
or a read-only key. By id, an item of a queue the key does not name and an id no item has get the same `404`
`not_found`. By reference, a queue the key does not name and a queue that does not exist get the same `403`
`forbidden`, as an add to it does, and a reference the queue does not hold is `404` `not_found`.

## Audit intake

`POST /v1/audit` on the service listener, with `Authorization: Bearer rpa_ck_…`: an audit key, a client key made for
this alone (`control key create --audit`). The key is looked up before anything else of the request is read: a
missing, malformed, unknown, expired or revoked key is `401` `unauthorized`, and a key for pools or queues is `403`
`forbidden` (as is a read-only key). An audit key is `403` `forbidden` on every other request of this protocol (the
worker leg, the machine list, the pool capacity, the work queues).

The body is JSON lines, `Content-Type: application/x-ndjson`: one event per line, each line ending with a line feed, at
most 100 events and 1 MiB in all (more: `413` `too_large`). An event is a JSON object of at most 65,536 bytes (more:
`413`) with these fields, and any others, which RPA Control keeps as sent:

| Field | Value |
|---|---|
| `v` | `1`. |
| `id` | A UUID in lowercase. |
| `time` | A time. |
| `instance` | A UUID in lowercase: the sender makes a new one each time its process starts. |
| `seq` | A whole number from 0, counting the sender's events within `instance`. |
| `event` | The event's name: two to four parts of lowercase letters, digits and `-`, joined by `.`, such as `bot.run`. |

Anything else, an object nested deeper than 32 levels, or a text with a NUL character, is `400` `invalid_message` for
the whole request, naming the line. RPA Control takes the event's source from the key, never from the body: it stores
each event with `source` set to `rpa-node` and the key's `id` and `name` added as `clientKey`, and it stores each
`instance` and `seq` once per key (a repeat is counted, not stored). It answers `200` with `{"stored": <n>,
"repeated": <n>}` once every event of the request is in its database, in the order of the lines, and stores nothing of
a request it refuses. While too many of the key's events wait for delivery (see the audit events page), it answers
`429` `rate_limited` with `Retry-After`. A sender sends a request again on `429`, `503` and any failure without an
answer; a request refused with `400` or `413` would be refused again, so it is split or dropped.

## Availability

RPA Control can run as two replicas, of which one leads. Both answer `GET /healthz` to the image's health command,
which sends the health token the replica wrote at start. Without that token `/healthz` answers `401`, the same in every
state. The replica that does not lead
answers every other request of the service listener (the machine leg, the worker leg, data channels, enrollment, the
machine list, the pool capacity, the audit intake, and in RPA Queue the work queue API and the review list) with `503`, `Retry-After: 1` and the error `not_leader`. A replica that stops leading closes its
connections with close code `1012`. Clients back off as [Errors](#errors) says, which brings them to the leader: a
worker's resume and a machine leg by the leader backoff of [Reconnecting](#errors), and a machine sends a data
channel open or an enrollment again sooner, by the rule for one-shot requests there, as a worker does its connect and
n8n its HTTP requests. A replica that loses the lease
while it handles a request answers `not_leader` too, possibly after it read the request, and has then spent and kept
nothing. On the admin listener (the admin API) the replica that does not lead first checks the admin key itself (without
a valid one, `401`), then passes the request on to the leader and returns its answer; it answers `503` `not_leader` only when no replica leads or the leader's admin listener cannot be reached.

## Without the machine side

RPA Queue, the image that holds the work queues, speaks this protocol without the machine side. It has no machine
leg, worker leg, data channel, enrollment, machine list or pool capacity: a request to any of their paths, plain or
upgraded, is answered as a path that does not exist, `404` with the error `not_found`, before anything of the request
is read. A machine takes it as any other 4xx (P: it waits and asks again), and a worker as well (S: it stops). The audit
intake is the same as in RPA Control.

RPA Control is the mirror image: it has no work queues. A request to the routes of [Work queues](#work-queues) or to
the review list is answered as a path that does not exist, `404` `not_found`, before anything of the request is read:
no body and no key lookup. A client points its queue credential at RPA Queue. RPA Control's admin API answers the
routes of the queues, their items and what they feed with `409` and the error `queues_off`, after the admin key, and
refuses a client key that names a queue the same way.

## Resumable data channel

A data channel as described above lives as long as its two connections: when the worker's connection or the machine's
data channel drops, the run's outcome is unknown, and the worker does not run it again by itself (see
[Reconnecting](#errors)). The **resumable data channel** lets a run survive such a drop, whether a network fault or the
loss of the RPA Control replica that relayed it: the worker connects again, the machine opens the channel again, and
each sends what the other has not received. The desktop runner and JSON-RPC protocol 1 inside the channel do not
change. The RPA Supervisor keeps its local connection to the runner while the channel is down, so to the runner, and to
the worker's JSON-RPC client, nothing happened.

It is a feature of version 1, named by the feature token `resumable-channel`. A channel runs with it only when the
machine, the worker and RPA Control all support it; every other channel runs exactly as [Data channel](#data-channel)
and [Worker leg](#worker-leg) describe. What works today: the frames, the rules below and their shared cases are fixed
and tested in the engine and the RPA Supervisor (see [Shared cases](#shared-cases)). The engine implements the
worker's side: it announces the feature on every connect and runs a channel as resumable when `ready` agrees it, with
the resume, the window and its budget as this section says. The RPA Supervisor implements the machine's side: it
announces the feature in its heartbeats and serves, holds and resumes a channel whose `open` agreed it. RPA Control
routes a resume: it agrees the feature when the machine's heartbeat and the worker's `X-RPA-Features` both name it,
keeps its record of each resumable channel in its database, and routes `GET /v1/connect?resume=<channel id>` by that
record, also on the replica that leads after a failover. A channel where the machine or the worker does not announce
the feature runs as version 1 first described it.

Terms used in this section: the **worker** is the RPA node's engine in an n8n worker; the **machine** is the RPA
Supervisor's connector, which holds the machine leg and the data channel; a **frame** is one binary WebSocket message
on a resumable channel.

### Agreeing on the feature

1. A machine that supports it lists `resumable-channel` in its heartbeat's `features`.
2. A worker that supports it sends the header `X-RPA-Features` on `GET /v1/connect`: feature tokens separated by commas
   (spaces and tabs around a token allowed), at most 32, for example `X-RPA-Features: resumable-channel`. RPA Control
   refuses a malformed value, or a second `X-RPA-Features` header, with `400` `invalid_message`. A service without the
   feature ignores the header, as it ignores every header it does not know.
3. When RPA Control supports it too, it agrees the feature for the channel it opens for that worker on that machine,
   and says so in two fields it adds to `open` (to the machine) and to `ready` (to the worker):

| Field | Value |
|---|---|
| `channelFeatures` | The feature tokens the channel runs with, in the format of `features`. Absent: none, and the channel runs as version 1 describes. Tokens a side does not know are kept and ignored. |
| `channelSecret` | The channel secret (`rpa_ch_…`, see [Secrets](#secrets)). Present exactly when `channelFeatures` holds `resumable-channel`, except in the `ready` that answers a resume, which never has one. |

The machine's `features` in `ready` still say what the machine supports, not how the channel runs: each side decides
on `channelFeatures` alone. A new worker behind an RPA Control that does not know the feature sees `resumable-channel`
in the machine's `features` but no `channelFeatures`, and runs the channel as version 1. So a side that does not
announce the feature (an older machine, an older worker, an older RPA Control) gets today's channel, unchanged, and
nobody sends it a frame it would not understand. A `channelFeatures` or `channelSecret` that does not follow the table
makes the whole message `invalid_message`.

**The channel secret.** RPA Control makes a new channel secret for each resumable channel when it sends `open`, and
gives it to the machine in `open` and to the worker in `ready`. It holds the secret only between those two messages:
it never stores it (not in its database, its record of the channel or its audit log) and never logs it, nor the
`open` and `ready` messages that carry it. Neither the worker nor the machine logs or prints it. To resume, the worker
shows the secret to the machine inside the channel, and the machine compares it in constant time. RPA Control checks
that a resume comes with the client key that opened the channel, the machine checks the secret: so neither another
client key, nor someone who can read RPA Control's database, can take a channel over.

### Frames

On a channel that runs with `resumable-channel`, every message in both directions, from the first after `ready`, is a
binary WebSocket message that holds one frame; a text message on such a channel is `invalid_message`. The first byte is
the frame's kind. Numbers are unsigned 32-bit integers, big-endian.

| Kind | Byte | Size in bytes | After the kind |
|---|---|---|---|
| `data` | 1 | 10 + the message | `flags` (1 byte: 1 for a text message, 0 for a binary one; the other bits are zero), `seq`, `ack`, then the message's bytes (a text message as UTF-8). |
| `ack` | 2 | 5 | `ack`. |
| `resume` | 3 | 55 | `lastReceived`, then the channel secret's 50 ASCII bytes. From the worker only, as its first frame on a resumed connection. |
| `resumed` | 4 | 5 | `lastReceived`. From the machine only, as its answer to `resume`. |
| `noresume` | 5 | 1 | Nothing: the sender keeps nothing for resume any more, so the channel can no longer resume. |
| `end` | 6 | 1 | Nothing: the sender ends the channel, and nothing will resume it. |
| `refuse` | 7 | 2 to 65 | An error code (the format of [Errors](#errors)): the sender refuses, then closes its connection. |

A data frame carries one message of the channel, exactly as version 1 would have sent it. A frame is at most **72 MiB**,
the data channel's limit, its header included, so the message in a data frame is at most 10 bytes less. A frame of a
kind this version does not know, of the wrong size, with a flag it does not know, with `seq` 0, with a `resume` secret
that is not a channel secret, or with text that is not UTF-8 (an overlong form, a surrogate, a character cut short) is
`invalid_message`; a larger frame is `too_large`. A text message keeps a byte order mark as it came. Unlike a control
message of an unknown type, a frame of an unknown kind is not ignored: the frames are a sequence, and a later layout
comes with a new feature token. A frame counts as received only when its whole WebSocket message has arrived: a
message cut off by a drop was never received, and is sent again whole.

### Sequence numbers and acknowledgements

- Each side numbers its data frames 1, 2, 3 and so on (`seq`), one count per direction for the life of the channel; a
  resume does not start it again. Frames of the other kinds have no `seq`.
- `ack` (in an `ack` frame or a data frame) and `lastReceived` (in `resume` and `resumed`) are the highest `seq` the
  sender has received in order, 0 for none. They are cumulative: an ack covers every frame up to it.
- A side delivers a data frame whose `seq` is the next one: the machine hands its message to the runner, the worker to
  its JSON-RPC client. A `seq` it already has is a duplicate: it drops the frame and acknowledges at once. A `seq`
  beyond the next one means a frame was lost, which a correct peer never causes: the side refuses with
  `invalid_message` and the channel ends.
- An ack above the highest `seq` its receiver has sent is `invalid_message`. An ack lower than one already received
  is stale and changes nothing: a frame sent again after a resume carries the ack it was written with.
- A side sends an ack at once when it has received 1 MiB or more that it has not acknowledged, or a duplicate, and
  otherwise within 1 second of receiving a data frame. A data frame it sends carries its ack and counts as one, and so
  do `resume` and `resumed`.

### What each side keeps

- Each side keeps every data frame it sent until the other acknowledges it, file answers included, and also the frames
  it numbered while the channel was down: the machine goes on reading the runner's answers, and they wait for the
  resume. What a side keeps comes to at most **80 MiB** per channel, counted as whole frames. A frame that would take a
  side over it makes that side give up resume: it sends `noresume` before that frame, drops what it kept and keeps
  nothing from then on. The channel goes on running; it can no longer resume. A side that receives `noresume` drops
  what it kept too. A side that goes over the cap while the channel is down has dropped frames the other side still
  needs, so the channel ends there.
- **The engine's budget.** An engine process (one n8n worker, with any number of channels) holds at most **256 MiB** for
  all its channels together: the frames it keeps for resume plus the bytes it has handed to its sockets that they have
  not sent yet (a kept frame that is also queued counts once). Before it writes a frame to a socket:
  1. If the frame fits in what is left of the budget, it is written.
  2. If not, and the frame's channel still keeps frames for resume, that channel gives up resume (`noresume`, as
     above) and the frame is checked again. That channel goes on running without resume; the others keep theirs.
  3. If it still does not fit, the write waits until the sockets have sent enough (write backpressure): the send on
     that channel completes only then. A stalled socket therefore holds back its own channel's writes instead of
     growing the process.

  A frame is written when nothing else is queued, whatever its size. The engine sends small requests; the large
  messages come from the machine (a file answer is one message). Those it receives are not part of the budget: the
  engine's limit for one message applies to them as it does on any data channel.
- The machine serves one channel at a time and has no budget besides the 80 MiB cap.

### Ending a channel

A side that is done sends `end`, then closes its connection with 1000: the worker when its run is over, the machine
when the runner has closed its local connection and the worker has acknowledged every frame the machine numbered
before that. A side that refuses sends `refuse` with the code, then closes with that code's close code where it has one
(`invalid_message` 4400, `too_large` 1009) and with 1000 otherwise. A side that receives `end` or `refuse` keeps
nothing and does not resume. Every other end of a connection (a close without `end` or `refuse` before it, whatever
its close code, or a broken connection) is a **drop**.

RPA Control still never forwards a peer's close code (it closes the other side with 1001), so a side learns how the
other ended from `end` and `refuse` alone. RPA Control reads a close 1000 from either side of the connection that
opened a resumable channel as its end, and any other close or break as a drop, after which it keeps its record of the
channel for a resume (below). On a connection that resumed the channel a close decides nothing, because a refused
resume closes with 1000 too: the record then ends when the machine's heartbeat no longer names the channel.

### Resuming

The worker resumes; the machine never starts a resume.

1. **The worker connects again.** A worker whose connection drops after `ready` on a resumable channel does not report
   the outcome as unknown yet. It sends `GET /v1/connect?resume=<channel id>` with the client key, `X-RPA-Policy-Hash`
   and `X-RPA-Run` it sent when it opened the channel. `resume` goes without `machine`, `pool` and `waitMs`: a request
   with any of them, or with `resume` twice, is `400` `invalid_message`. A refusal with `not_leader`, `rate_limited`
   or `internal_error`, a standard close code or no answer at all make it try again after the leader backoff of
   [Reconnecting](#errors) (a random time between 0 and min(5 s, 0.5 s × 2^attempt), full jitter, attempt
   counting from 0, `Retry-After` as the floor), until its window ends; any other refusal ends the run as the window's end does. A refusal without a protocol error body (a load
   balancer's page while a replica fails over) goes by its status: 5xx and 429 are tried again, any other stops.
2. **RPA Control routes it by its own record.** It checks the request as it checks a connect (the key first, then its
   caps, the query and headers, the policy hash when required), then looks up its record of the channel: a channel it
   opened as resumable, for this client key, that has not ended. The record is kept in its database, written when the
   channel opens and removed when it ends, so the replica that leads after a failover routes by it; a machine's
   heartbeat that names the channel is compared with the record, never trusted in its place. Without such a record (an
   unknown channel id, another key's channel, a channel opened without the feature, one that ended or whose window
   passed) it answers `404` `channel_unknown`: the same answer for each, so a caller learns nothing about channels of
   other keys. Otherwise it answers `101` at once, pings the worker every 20 seconds while it waits, and sends the
   machine `resume` with the channel id and a new nonce once the machine's leg is authenticated (the machine may be
   connecting again itself, after a failover). When the machine has not opened the channel within 10 seconds of
   `resume`, or the record's time runs out first, RPA Control closes the worker's connection with 4440 and reason
   `channel_unknown`. After a drop, RPA Control keeps the record until the machine's heartbeat no longer names the
   channel, which is what normally ends it (the machine stops naming it when its window ends), and in any case for at
   most 600 seconds; until then it does not offer the machine to another run.
3. **The machine opens the channel again.** A machine acts on `resume` only for a channel it holds for resume (with its
   connection open or dropped) and within its window; any other `resume` it ignores. It opens `GET /v1/data/<channel
   id>` exactly as after `open`: signed with purpose `data` over the nonce of the `resume`, within 10 seconds (an answer
   `503` is tried again within them as [Data channel](#data-channel) says), accepted once by RPA Control, and counted
   in its 10 data channels per minute. The rule that a machine opens a channel id only
   once applies to `open`, not to `resume`. A machine names the channel in its heartbeat's `channel` while it holds it
   for resume, also on a new machine leg, and RPA Control accepts a heartbeat that names a resumable channel it holds a
   record of for that machine on any of its legs.
4. **RPA Control joins them** and sends the worker `ready` with `channelFeatures` (holding `resumable-channel`) and no
   `channelSecret`. From then on it relays frames as on any data channel.
5. **They say what they last received.** The worker's first frame is `resume` with its `lastReceived` and the channel
   secret, and it sends nothing else until `resumed` arrives. The machine checks, in this order: the secret (else it
   sends `refuse` `resume_refused`); that it can still resume (else `refuse` `resume_lost`); that `lastReceived` is
   neither above the highest `seq` it has sent nor below the highest ack it had from the worker (else `refuse`
   `invalid_message`). A first frame other than `resume` gets `refuse` `invalid_message`. The machine closes a
   resumed connection whose first frame has not arrived within **10 seconds** of the connection, and changes nothing
   else. **A refused resume changes nothing on the machine:** it closes the connection that brought it and keeps its
   earlier connection if that is still open, or goes on waiting for a resume until its window ends. So a request with the right client key and a
   wrong secret can neither take the channel over nor break the connection the run is using.
6. **Each sends the rest.** On a resume it accepts, the machine closes its earlier connection for the channel if one is
   still open, answers `resumed` with its own `lastReceived`, sends again every data frame above the worker's
   `lastReceived` in order, and goes on. The worker checks the machine's `lastReceived` the same way (else it sends
   `refuse` `invalid_message`, and the run's outcome is unknown) and sends again every data frame above it. Each side
   drops what the other's `lastReceived` covers. A frame sent again keeps its `seq`.

**A step never runs twice because of a resume.** The machine hands each `seq` to the runner once and the worker each
answer to its JSON-RPC client once, and neither side sends a request again at the JSON-RPC level. The runner sees one
connection and the worker's request ids go on counting. The run's lease heartbeats numbered while the channel was down
are delivered after the resume and renew the lease only then: they do not hold the lease while the channel is down
(see the window, below).

**The window.** A dropped channel can resume only while the runner still holds its run, and the runner's lease does
not count from the drop. The runner renews the lease (`leaseMs` of `run.begin`, 5 to 600 seconds; 60 seconds by
default through RPA Control) whenever it ends a request for the run, and never lets the run go while it is still
handling one, so the lease counts from the last message of the run the runner answered. While the channel is down
nothing reaches the runner, and the lease runs out as if the worker had gone.

The machine decides. It keeps a dropped channel for resume while its own count says the runner still holds the run:
the lease, counted on its monotonic clock from the last message of the run it handed to the runner or received from it
(the RPA Supervisor's run watch, which already keeps a machine from being offered while the runner holds a run), and,
before `run.begin` names a lease, until 60 seconds after `open`. While it waits it keeps its connection to the runner
and its hold on the bot user's session: it does not sign the user out. The worker counts the same lease from the later
of the last message it sent that the machine acknowledged and the last message it received, so its window ends no
later than the machine's, except by the time one message takes from the machine to the worker. A worker that resumes
after the machine's window ended gets `resume_lost` (the machine still remembers the channel) or `channel_unknown` (it
does not), never a run the runner has let go.

When the window passes, the worker stops trying and the run ends as it does today, outcome unknown, with whether a
write went out; the machine closes its connection to the runner, ends the channel and no longer names it in its
heartbeat. The runner has let the run go by then, or does so when its own lease runs out.

The machine's count and the runner's are close but not the same: the machine counts a request from the moment it
hands it over and an answer from the moment it reads it, the runner from the moment it ends the request. Two cases
follow:

- An action longer than the lease, still running when the channel drops: the runner holds the run until the action
  ends, but the machine's count can run out first. The machine then ends the channel and closes its connection to the
  runner, which cancels what is in flight, and the run's outcome is unknown, as today. (An answer that comes first
  renews both counts.)
- A resume the machine accepts in the moment between the end of the runner's lease and the end of its own count (the
  time an answer takes from the runner to the machine on the same computer) succeeds as a channel, but the runner has
  already ended the run as on `run.end`: it closed the apps the run started, deleted the run's export folder and
  released its lock. The worker's next request for the run (often a lease heartbeat sent again) is answered with the
  runner's JSON-RPC error -32008 `no_run` ("no active run with that id"), and the run ends as it does today when the
  runner no longer has a run: failed as `runner_unavailable`, saying the runner no longer has the run, its outcome
  unknown, with whether a write went out.

During a rolling upgrade, a resume that reaches a replica without the feature is refused with `400` `invalid_message`
(as that replica refuses every `resume`), and the run ends as it does when the window passes.

### What happens at each drop

| The drop comes | The worker | The machine | Result |
|---|---|---|---|
| Before `ready` | Acts on the close as [Reconnecting](#errors) says. | Holds no channel for the worker yet. | Nothing ran. |
| After `ready`, before the worker sent anything | Resumes with `lastReceived` 0. | Waits for the resume. | The run goes on. |
| After the worker sent requests, before any ack | Resumes; `resumed` says which requests arrived; sends the others. | Has handed each request that arrived to the runner once. | Each request reaches the runner once. |
| In the middle of a frame | The cut message was never received; its sender sends it again whole. | The same. | Each message once. |
| During a file answer | Resumes with a `lastReceived` below the answer. | Kept the whole answer (within 80 MiB) and sends it again. | The answer arrives once. |
| During the resume exchange | Resumes again, within its window. | Changes nothing until it accepts a resume. | As the next resume. |
| After the final answer was sent, before it was acknowledged | Resumes and gets the answer if it lacks it; if it has it, may resume only to send `end`. Never sends the request again. | Sends the answer again if the worker lacks it; the request, if it came again, is a duplicate and never reaches the runner. | The step ran once. |
| After `end` | Does not resume. | Closes its connection to the runner. | Done. |
| After either side gave up resume | Does not resume; the run ends as today. | Ends the channel at the drop. | Outcome unknown, as today. |
| The window passes | Stops trying; the run ends as today. | Closes its connection to the runner. | Outcome unknown, as today. |
| Just as the runner's lease runs out | Its resume succeeds, but its next request is answered with the runner's error `no_run`; the run ends as today. | Accepted the resume before its own count of the lease ended. | Outcome unknown, as today. |
| The RPA Control replica is lost | Resumes through the replica that leads next (`not_leader` and broken connections are retried). | Its machine leg connects again; it acts on the new leader's `resume`. | The run goes on. |
| The machine's service restarts | Gets `channel_unknown`: no machine answers the `resume`. | Holds nothing after a restart. | Outcome unknown, as today. |
| The worker's process restarts | Nothing resumes the channel. | Waits out its window. | Outcome unknown, as today. |

### Errors

The codes this feature adds (S: the worker stops, and the run ends as it does when the window passes):

| Code | HTTP | Close | Frame | Sent by | Worker | When |
|---|---|---|---|---|---|---|
| `channel_unknown` | 404 | 4440 | | service | S | No record of a resumable channel with that id for this client key (unknown, another key's, opened without the feature, ended, or past its window), or the machine did not open the channel within 10 seconds of `resume`. |
| `resume_refused` | | | yes | machine | S | The secret in `resume` is not the channel's. |
| `resume_lost` | | | yes | machine | S | The machine gave up resume (over its cap, or after the worker's `noresume`), so it no longer has what the worker lacks. |

"Frame: yes" means the code comes in a `refuse` frame, which RPA Control relays; RPA Control then closes the worker's
connection with 1001 as for any channel. A `refuse` may also carry `invalid_message` or `too_large`. A worker that does
not know `channel_unknown` reads the close code 4440 by its class, as a 4xx, and stops as well.

### Limits

| Limit | Value | Name in `resume/constants.json` |
|---|---|---|
| A frame, its header included | 72 MiB | `maxFrameBytes` |
| The highest `seq`, ack and `lastReceived` | 4,294,967,295 | `maxSeq` |
| What one side keeps for the other, per channel | 80 MiB | `maxUnackedBytesPerChannel` |
| The engine's budget per process: kept frames plus bytes queued on its sockets | 256 MiB | `engineBudgetBytes` |
| An ack is due at once from this much received and not acknowledged; else within | 1 MiB; 1 s | `ackAfterBytes`, `ackDelayMs` |
| Before `run.begin` names a lease, the window ends this long after `open`; the runner's longest lease, and the longest RPA Control keeps a dropped channel's record | 60 s; 600 s | `defaultResumeWindowMs`, `maxResumeWindowMs` |
| The leader backoff (full jitter) of a worker's resume, of a worker's connect from its fifth and n8n's HTTP requests from their thirteenth `not_leader` in a row and of a machine leg answered `not_leader`: first; longest | 500 ms; 5 s | `resumeBackoffInitialMs`, `resumeBackoffMaxMs` |

### Shared cases

The cases are in `images/control/protocol/fixtures/resume/`: `constants.json` (the names, frame layout, limits and
codes of this section), `frames.json` (frames as bytes, read and written), `offer.json` (the two fields of `open` and
`ready`) and `window.json` (one side's acknowledgement and resume rules as steps: what it keeps, sends again, delivers
or refuses). The engine (`packages/engine/src/desktop/resumable.ts`) and the RPA Supervisor
(`desktop/runner/src/Rpa.Supervisor.Core/Control/ResumableFrames.cs`) run every case, and both run two windows over
random drop points to check that every message arrives exactly once. RPA Control relays frames without reading them:
it holds the constants and runs the `offer.json` cases (`images/control/protocol/resumable.mjs`), and a test compares
this section's tables with `constants.json`.

## Limits

| Limit | Value | Name in `constants.json` |
|---|---|---|
| Time to authenticate, from the challenge | 10 s | `authTimeoutMs` |
| A machine closes a connection with no `welcome`, counted from the upgrade, after | 30 s | `welcomeTimeoutMs` |
| A machine gives up an upgrade that got no answer (a 101, or a refusal with its whole body) after, from the dial | 60 s | `connectTimeoutMs` |
| After a close frame, an end waits for the peer to end the TCP connection at most | 1 s | `closeHandshakeTimeoutMs` |
| Time to open a data channel after `open` | 10 s | `openTimeoutMs` |
| A machine sends a one-shot request (a data channel open, an enrollment), a worker its connect, and n8n an HTTP request, again after 503 not_leader (plus the random part below) | 250 ms | `notLeaderRetryMs` |
| Data channels a machine tries in any minute | 10 | `maxChannelAttemptsPerMinute` |
| Channel ids a machine remembers having acted on, at least | 1,024 | `rememberedChannelIds` |
| Unauthenticated machine-leg connections from one address; the IPv6 prefix that counts as one address | 64; 64 bits | `maxUnauthenticatedPerAddress`, `ipv6PrefixBits` |
| Unauthenticated machine-leg connections in all | 4,096 | `maxUnauthenticatedTotal` |
| Any message before authentication | 4,096 bytes | `maxPreAuthMessageBytes` |
| Control message | 1 MiB | `maxControlMessageBytes` |
| Message on a data channel | 72 MiB | `maxDataMessageBytes` |
| Heartbeat interval; least gap between heartbeats | 20 s; 1 s | `heartbeatIntervalMs`, `minHeartbeatGapMs` |
| Offline after no heartbeat for | 60 s | `offlineAfterMs` |
| Ping interval (machine legs, waiting workers) | 20 s | `pingIntervalMs` |
| A machine that received nothing reconnects after | 60 s | `silenceTimeoutMs` |
| Time a duplicate's first connection has to answer a ping | 5 s | `duplicateProbeMs` |
| Control messages from a machine in any window; the window | 30; 20 s | `maxMachineMessages`, `machineMessageWindowMs` |
| Wait for a free machine: by default; at most | 300 s; 3,600 s | `defaultWaitMs`, `maxWaitMs` |
| `Retry-After` on 503 and 429 | 1 s | `retryAfterSeconds` |
| Largest `Retry-After` a client honours | 3,600 s | `maxRetryAfterSeconds` |
| Back off (full jitter): first; longest | 1 s; 60 s | `backoffInitialMs`, `backoffMaxMs` |
| A pending machine tries again after (plus the random part below) | 60 s | `pendingRetryMs` |
| A parked machine tries again after (plus the random part below) | 3,600 s | `parkedRetryMs` |
| Random part added to the pending and parked waits, to a data channel's open again, and to a `Retry-After` that decides a wait | up to 50 % | `retryJitterPercent` |
| The back off starts again after a leg stayed authenticated for | 60 s | `stableAfterMs` |
| A machine leg waits by the leader backoff after 503 or 1012 not_leader, from the first of a row, for less than | 60 s | `leaderSearchMs` |
| Random wait before a machine's first attempt after its process starts | up to 5 s | `maxStartDelayMs` |
| `X-RPA-Run` | 4,096 characters | `maxRunHeaderChars` |
| JSON nesting | 32 levels | `maxJsonDepth` |
| Bot name | 200 characters | `maxBotNameChars` |
| Error message | 2,000 characters | `maxErrorMessageChars` |
| Refusal body a client reads | 64 KiB | `maxRefusalBodyBytes` |
| Run metadata `version` | 2,147,483,647 | `maxRunVersion` |
| Feature tokens in a list | 32 | `maxFeatures` |
| Fragments of one WebSocket message; least fragment a sender sends | 8,192; 16 KiB | `maxFragments`, `minFragmentBytes` |
| Enrollment token: uses; lifetime | 500; 168 hours | `enrollmentTokenMaxUses`, `enrollmentTokenMaxHours` |
| Queue claim: items, wait, lock, limit; a queue's lock unless set otherwise; claims waiting per client key | 50; 25 s; 30 to 3,600 s; 100; 3,600 s; 100 | `queueNext` |
| Queue item payload, result; error text; claim answer | 262,144 bytes each; 8,192 characters; 16 MiB | `queueLimits` |
| Queue add: items; size; reference; priority | 100; 16 MiB; 256 characters; 0 to 100 | `queueLimits` |
| Queue defer: how far ahead (an add's time: at most the same) | 30 s to 30 days | `queueLimits` |
| Queue defer: the deferrals a defer may name before review | 1 to 10,000 | `queueLimits` |
| Review list: items in one answer | 100 | `queueLimits` |
| Audit intake: event; events, body of one request | 65,536 bytes; 100, 1 MiB | `auditLimits` |

RPA Control reads at most 16 KiB of an enrollment request's body and refuses a larger one with 413 too_large before it
reads more of it. The largest enrollment request this version allows is 476 bytes. This limit is RPA Control's own and
is not in `constants.json`: no peer has to check it.

## Versions

The protocol's name, `rpa-control/1`, is in the machine leg's challenge and in every heartbeat, and the path prefix
`/v1` is its version: RPA Control keeps serving `/v1` while version 1 peers exist. Within version 1, peers may add
fields, message types and feature tokens, which older peers ignore; anything that changes the meaning of an existing
field, path or signed text makes a new version.

**Compatibility.** What a version 1 peer does with something a later peer adds:

- A new field: ignored, in every message and body.
- A new message type: reported as `unknown_type` and dropped; no connection closes over it (except before `welcome`
  on the machine leg, where only `auth` is allowed).
- A new value of an open enumeration: kept as given, if it has the enumeration value format.
- A new feature token: kept and ignored, if it has the feature format and the list stays at 32 tokens.
- A new error code: kept as given; the client acts on its HTTP status or close code (see Reconnecting).
- A new close code: handled by its class. Only codes 4400 to 4499 can make an older client stop (a worker) or wait
  (a machine); every other new code makes it retry.

Two traps: an enumeration value or a feature token outside its format (`auto_sign_in`, `resume_v2`) makes the whole
message `invalid_message`, and the receiver closes the connection; so a later version keeps to both formats.

These changes need a new protocol version: a new curve or key length, or an `auth` larger than 4,096 bytes; a
`challenge` or `welcome` larger than 4,096 bytes (a version 1 machine closes the leg over it, and would never connect);
a binary message on the machine leg; serving RPA Control under a path prefix; a new field in a signed text; a second
control message on the worker leg before the pass-through (version 1 allows exactly one, `ready`); a new query
parameter with a meaning (an older service ignores unknown parameters); a new format for enumeration values, feature
tokens or times; a change of the audience derivation; any answer that stops a machine for good (it needs answers
that RPA Control signs with a key the machine trusts).

## For implementers

The three implementations are `images/control/protocol/` (RPA Control, Node.js, no dependencies),
`packages/engine/src/desktop/control-protocol.ts` (the engine: a typed copy of the worker leg, the error answers and
the names and limits) and `desktop/runner/src/Rpa.Supervisor.Core/Control/ControlMessages.cs` (the RPA Supervisor, C#).
The RPA node loads RPA Control's own copy for the work queues. The machine side implements everything except the work
queues, the review list, the machine list, the pool capacity and the audit intake (`constants.json` lists those keys
under `machineSide.without`).

The shared cases are in `images/control/protocol/fixtures/`: every message kind has a file of cases, each with an input
and either the value a parser must return or the code and field it must refuse with; `constants.json` holds the names,
formats (with samples each must accept and refuse), limits and codes of this page (with the machine's and the worker's
action for each code, and the closes a machine sends itself), `reconnect.json` the reconnect rules (the action, the
wait for a given random number, and the reading of `Retry-After` headers), `not-leader-again.json` when a machine sends a
data channel open or an enrollment again after `503` `not_leader` (RPA Control and the RPA Supervisor; a worker sends
neither), and `audience.json` the
audience a machine derives from a URL (RPA Control and the RPA Supervisor; a worker never derives one). The keys in `signatures.json` were
made for the fixtures only, and every secret in the fixtures is a synthetic value. The work queue cases are in
`fixtures/queue/`, which RPA Control runs and the other two do not. Each implementation runs every
file it implements:

```
node --test "images/control/test/*.test.js"
pnpm --filter n8n-rpa-engine exec vitest run test/control-protocol.test.ts
dotnet test desktop/runner/test/Rpa.Supervisor.Core.Tests
```

A change to the protocol changes this page, the fixtures and all three implementations together; a test compares this
page's error and limits tables and its table of a machine's own closes with `constants.json`. For tests,
`images/control/protocol/fake-machine.mjs` is a machine with a software key and an in-process runner that follows the
order of messages, the limits, the reconnect rules and the opening of a data channel again above,
`images/control/protocol/ws.mjs` a WebSocket that keeps the frame rules above, and
`packages/engine/test/fake-control.ts` an RPA Control that serves the worker leg in front of fake runners.
