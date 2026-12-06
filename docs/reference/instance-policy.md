# Instance policy

For whoever runs n8n: a file that says which approval keys this n8n instance trusts and which services its bots may
use. Workflow editors cannot change it, and it only makes the RPA node stricter.

**Contents:** [What it does](#what-it-does) · [Where it goes](#where-it-goes) · [An example](#an-example) ·
[The keys](#the-keys) · [How the node reads it](#how-the-node-reads-it) · [The policy hash](#the-policy-hash) ·
[When the policy is not valid](#when-the-policy-is-not-valid) · [Refusals](#refusals) ·
[Secrets that require a policy](#secrets-that-require-a-policy) · [Services that require a policy](#services-that-require-a-policy) ·
[Audit events](#audit-events)

## What it does

Without a policy, the RPA node trusts the credentials a workflow holds. Whoever can edit the workflow can then attach
their own RPA Browser or RPA Desktop Runner credential that points at a service they run, and an approved bot would
type its secrets there. They can also add a key pair of their own to the credential that checks approvals. The instance
policy closes these doors for the whole n8n instance:

- **Trusted keys**: only approvals signed with these keys run.
- **Required approvals**: nothing that no approval covers may write. Run Steps runs only approved steps, Fill and
  Submit Form is refused, and no model acts in a desktop app. What still runs without an approval runs in a browser
  that does not send a request other than GET, HEAD or OPTIONS, except a declared sign-in and the RPA Site Login's
  **Requests That Only Read**.
- **Allowed services**: the node connects only to the browsers, RPA Control and RPA Queue services listed here.
- **Direct desktop runners**: you can turn them off.
- **Audit events**: approvals, imports, runs and refusals go to your SIEM, and approvals or runs can require them.
- **AI**: you can turn AI repair off, or allow it without screenshots, for every bot at once.

Two switches outside the file make a policy a condition: a secret credential can refuse to be used, and the browser
service and RPA Control can refuse a caller, on an n8n process that runs without one (see
[Secrets that require a policy](#secrets-that-require-a-policy) and [Services that require a policy](#services-that-require-a-policy)).

The policy holds no secret: key fingerprints, public keys, addresses and file paths only. Never put a password or token
in it.

## Where it goes

Set one of these two environment variables on **every** n8n process that runs workflows: the main instance, every
worker and every webhook processor. A process without the variable runs with no policy.

| Variable | Value |
|---|---|
| `RPA_POLICY_FILE` | The absolute path of the policy file, for example `/etc/rpa/policy.json`. |
| `RPA_POLICY` | The policy itself, as JSON text. |

Set only one of them. When neither is set, the node has no policy. Set to anything else (empty, a relative path, a file
that is not there, both variables at once), the policy is not valid and no RPA operation runs.

**Make the file read-only for n8n.** Workflow editors run code and file nodes as the user n8n runs as. If that user can
write the policy file, or any directory on its path, an editor can rewrite the policy. Mount it read-only and let
only an administrator change it. Setting the file's permissions is your job: the node does not check them.

Docker Compose:

```yaml
services:
  n8n:
    environment:
      RPA_POLICY_FILE: /etc/rpa/policy.json
    volumes:
      - ./rpa-policy.json:/etc/rpa/policy.json:ro
```

Kubernetes: put the file in a ConfigMap, mount it read-only (for example at `/etc/rpa`) in the n8n pods, and set
`RPA_POLICY_FILE` to `/etc/rpa/policy.json`. The node follows the symbolic links Kubernetes uses for such mounts.

## An example

```json
{
  "version": 1,
  "signing": {
    "required": true,
    "trustedKeys": [
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    ]
  },
  "services": {
    "browser": [
      { "url": "ws://browser:3000" },
      {
        "url": "wss://browser.example.com:3000",
        "fingerprints": ["5E:0B:8D:21:4C:93:7A:F2:66:10:3E:9C:D4:85:2B:71:0A:C9:E7:53:18:6F:42:B0:9D:3C:57:E8:A1:26:F4:0D"]
      }
    ],
    "control": [
      { "url": "https://control.example.com" }
    ]
  },
  "desktop": {
    "direct": false
  }
}
```

This instance runs only approved steps, and only approvals signed with the one listed key. Its bots use the browser
service `browser` of the compose stack, or the one at `browser.example.com` when the credential pins its certificate.
They reach desktop machines only through RPA Control at `control.example.com`, never through a direct runner.

## The keys

Every key is optional except `version`. A key that is left out leaves that part of the node as it is without a policy.
A key this version of the node does not know makes the policy invalid, so a policy written for a newer version never
runs looser on an older node.

| Key | Value | What it does |
|---|---|---|
| `version` | `1` | The format of the file. Required. |
| `signing.trustedKeys` | A list of keys, each a fingerprint or a public key (see below). 1 to 1,024. | Run Steps accepts only key-pair approvals signed with one of these keys: any other refuses with `script_untrusted` (reason `key_untrusted`). Leave the key out to accept every This Instance key of the RPA Step Verification credential; an empty list is refused. Sign Steps' **Check Only** checks against the same list. |
| `signing.required` | `true` or `false` | `true`: nothing that no approval covers may write. **Refused**, before a browser or a machine is reached: a Run Steps node with **Require Signed Steps** off or **Allow Unsigned Writes** on (browser and desktop steps alike), and **Fill and Submit Form**. **Not started**: AI repair of desktop steps, since on a desktop nothing at the network stops a click; the approved steps still run, and a drift says why no repair ran. What still runs without an approval, and why it cannot write, is [below the table](#what-signingrequired-still-runs). What counts as an approval does not change: `signing.trustedKeys` and `acceptHmacUntil` apply as always. Default `false`. |
| `acceptHmacUntil` | A day as `YYYY-MM-DD`, no later than `2027-06-30`. | The last day (UTC) on which Run Steps runs an HMAC approval (`pw-steps/2`, the 0.2 kind); from the next day each run of one refuses. Left out, the last day is 2027-06-30. A later day is refused: a policy can only end HMAC approvals earlier. |
| `maxApprovalDays` | A whole number from 1 to 3,660. | How many days a key-pair approval Sign Steps makes stays valid; then runs refuse it with `script_untrusted` (reason `statement_expired`) until it is approved again. Left out, 3,660 days. An approval made earlier keeps the end it was signed with. |
| `services.browser` | A list of services (see below). At most 64. | The RPA Browser credentials the node may use. With the list, a credential whose address is not listed is refused, and so is **Local Browser** (a browser inside n8n's own container). The credential's Endpoint URL may then hold no query (`?`) or fragment (`#`), since a browser server can read options there, such as a proxy to send the bot's traffic through. An empty list allows no browser. |
| `services.control` | A list of services. At most 64. | The RPA Control addresses the node may connect to. An empty list allows none. |
| `services.queue` | A list of services. At most 64. | The RPA Queue addresses the RPA Queue credential may connect to, for the work queue operations, List Review Items and the RPA Queue Trigger. An empty list allows none. Left out, see [RPA Queue addresses](#rpa-queue-addresses). |
| `desktop.direct` | `true` or `false` | `false` turns direct desktop runners (the RPA Desktop Runner credential) off. Default `true`. |
| `desktop.evidence` | `"on"` or `"off"` | `"off"`: a failed desktop run carries no [failure evidence](errors.md#failure-evidence-of-a-desktop-run) (the masked picture of the app and its control list), whatever a node says, and the runner is not asked for any. `"on"`: a failed item that n8n keeps (On Error set to Continue) carries it, at most 10 items per node run. Left out, `"on"`. Evidence stays in n8n's own binary data store with the execution until n8n prunes it, and anyone who can open the workflow's executions can read it, and so can any node fed from the RPA node's error output. Set `"off"` when those people may not see what the apps show ([what is not masked](security.md#desktop-runs)). |
| `audit.url` | An `https://` address with a host, and maybe a port and a path; no user name, password, `?` query or `#`. With `audit.clientKeyFile`, RPA Control's address alone, without a path. | Where the node sends its [audit events](#audit-events): the receiver, or RPA Control. Required with `audit`. |
| `audit.hmacKeyFile` | The absolute path of a file. | The key that signs each delivery to the receiver (`X-RPA-Signature`): at least 32 characters, such as the output of `openssl rand -hex 32`. With `audit`, give this or `audit.clientKeyFile`, not both. |
| `audit.clientKeyFile` | The absolute path of a file. | An audit key (`rpa_ck_…@<host>`, as `control key create --audit` printed it): the node posts its events to RPA Control or RPA Queue at `audit.url`, which stores them and delivers them with its own. The address after the `@` must be `audit.url`'s, and with `services.control` or `services.queue` set, `audit.url` must be one of the addresses those lists hold. With `audit`, give this or `audit.hmacKeyFile`, not both. |
| `audit.required` | `"approvals"`, `"runs"` or `"all"` | What does not happen unless its event was accepted within 5 s: `approvals` Sign Steps' approvals, rejections and re-signings; `runs` Run Steps' runs and the items of Screenshot, Get Page, Save as PDF, Extract Data, Fill and Submit Form and Download File; `all` both. Left out, nothing waits. |
| `ai` | `"off"`, `"text"` or `"on"` | What the node may send to a chat model, for every bot on this instance, whatever a node or an approval says. `"off"`: no AI repair, for browser and desktop steps and in Import Steps (steps still run; a drift says the policy turned repair off, and a first run with empty steps, which is all AI, is refused). `"text"`: AI repair from the text view only, never a screenshot. `"on"`: the node's settings and the approval decide. Left out, `"on"`. A run takes the strictest of this key, the node's **AI Repair** and **Show the Model Screenshots**, and the approval's **AI Repair** and **Pictures**. What each value changes in what is sent: [What the node sends to an AI model](ai-data.md). |

### RPA Queue addresses

With `services.queue` set, an RPA Queue credential's address must be one it lists. Without it, and with
`services.control` set, the address must be one `services.control` lists, so a policy written for 0.3.0, when the work
queues were in RPA Control, does not start allowing any address. An installation upgraded from 0.3.0 with
`services.control` adds a `services.queue` list with the RPA Queue address before its workflows use the RPA Queue
credential. With neither list, any address is allowed.

`services.control` keeps its own meaning when `services.queue` is set: left out, it allows any RPA Control address,
as before. An installation with RPA Queue and no RPA Control that wants no RPA Control reached sets `"control": []`,
an empty list, which allows none.

### Upgrade from 0.3.0

The order matters:

1. Install the new package on every n8n process first: the main instance, every worker and every webhook processor.
   The 0.3.0 node does not know `services.queue`. On a process that still runs it, a policy with that key is not valid
   (`unknown key "queue"`), and no RPA operation runs there.
2. Then put the RPA Queue address on a list, before `setup --queue` or a credential made by hand. Add `services.queue`
   with it. With `services.control` set and no `services.queue`, the address must be in `services.control` instead:
   otherwise the RPA Queue credential's test fails with
   `instance policy: the RPA Queue credential's address … is not one this n8n instance allows`. With neither list,
   nothing is to be done.

To go back to 0.3.0, take `services.queue` out of the policy before any process runs the 0.3.0 package again.

### What `signing.required` still runs

These run without an approval under `signing.required`. In every one of them a websocket is closed as soon as the page
opens it.

- **Screenshot, Get Page, Save as PDF, Extract Data and Download File.** They type nothing and use no RPA Site Login.
  A request other than GET, HEAD or OPTIONS is not sent: when it would load a new page in the main window the item
  ends, otherwise it is logged as a blocked request (`blockedRequests`) and the item goes on. A link on an allowed
  site is fetched with GET whatever its address says, one that sounds destructive (such as `/delete`) included. Their
  output is data: what they read (a picture, a page, a PDF, rows, a file) and a copy of the steps they ran, which Run
  Steps runs only once they are approved.
- **Import Steps' trial and replay** (with or without **Try Only**), and **a browser's first run and AI repair**. They
  run under the no-write policy. A request other than GET, HEAD or OPTIONS is not sent, except a sign-in POST to a page
  the RPA Site Login declares and a request listed in its **Requests That Only Read**. In a first run or an AI repair
  (Import Steps' included) it ends the run. In Import Steps' trial and replay, one that the steps' own page sends is
  recorded for the approver and the run goes on, unless it would load a new page in the main window; any other ends
  the run. A link in the main window whose address sounds destructive is not fetched, and ends the run. The steps they
  produce run only once approved. Import Steps delivers no rows and no file contents, a first run delivers only its
  steps, and an AI repair of approved steps may deliver the rows it read.

What remains in both: a link fetched with GET that changes something on the site. In the first group that includes a
link whose address sounds destructive; in the second, only one that does not. And in the second group, the real
sign-in with the RPA Site Login.

**A trusted key** is either:

- its fingerprint: 64 hexadecimal digits, the SHA-256 of the public key's DER form. For a key in `key.pem`:
  `openssl pkey -pubin -in key.pem -outform DER | openssl dgst -sha256`;
- or the Ed25519 public key itself as one PEM block, written as a JSON string with `\n` for each line end:
  `"-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA…\n-----END PUBLIC KEY-----\n"`. The node checks that it is a usable
  Ed25519 key and keeps its fingerprint.

A key ID is not a trusted key: anybody can give their key any ID. A private key (`BEGIN PRIVATE KEY`) is refused: if
one was put in the file, remove it and replace that key pair, since its private key is no longer secret.

**A service** is an object:

- `url` (required): only a scheme (`ws://`, `wss://`, `http://` or `https://`), a host and, when it is not the
  scheme's default, a port. No path, no `?` query, no `#`, no user name or password, no white space at either end, and
  no `*`: list each address. A credential matches when its
  address has the same scheme, host and port; its path and query do not matter. `wss://browser.example.com:443` and
  `wss://browser.example.com` are the same service, `ws://` and `wss://` are not.
- `fingerprints` (optional): SHA-256 certificate fingerprints, 64 hexadecimal digits each, with or without a colon
  between pairs. With them, the credential must pin one of them: for RPA Browser its **Certificate Fingerprint** (or
  the fingerprint in its Connection Line), for RPA Control the CA certificate of its private chain: every CA certificate
  in the RPA Control credential's CA Certificate must be listed, since the connection trusts each of them. Without them, any
  certificate the credential accepts will do. Only a `wss://` or `https://` address can have them: a certificate is
  pinned only over TLS.

The product writes no query on a browser address: the Connection Line becomes `wss://<host>:<port>`, and the setup
command's `--browser-url` refuses one, so with `services.browser` set a credential that has a query was written by
hand.

## How the node reads it

- **When**: each time an RPA node runs, once, before its first item. Every item and every check of that run uses
  what was read then.
- **Changes**: an edited file counts from the next node run, without restarting n8n. A run already going keeps the
  policy it started with. The node reads the file's bytes every time and does not go by its modification time.
  Replace the file in one step (write a new file, then rename it over the old one, as Kubernetes does): a run that
  reads a half-written file finds it not valid and runs nothing.
- **Strict JSON**: UTF-8 without a byte order mark (some Windows editors add one: save as "UTF-8", not "UTF-8 with
  BOM"); no comments; no trailing commas; no key twice in one object; nothing after the closing `}` but spaces and line
  ends; nesting at most 16 deep.
- **Size**: at most 262,144 bytes. It must be a regular file (a symbolic link to one is fine), not a directory or a
  pipe.
- **Logs**: the node writes no part of the policy to a log. Its messages name the variable, the file's path, a
  position or a key's name, never a value from the file.

## The policy hash

The policy hash is the SHA-256, as 64 lowercase hexadecimal digits, of the exact bytes of the policy: the file as it is
stored, or the text of `RPA_POLICY` in UTF-8. Any changed byte, a space or a line end included, changes the hash, so
put the same file on every process to see the same hash everywhere (`sha256sum /etc/rpa/policy.json` prints it).

With a valid policy, Run Steps' Data items carry it as `policyHash`, and every error item of the node carries it as
`details.policyHash`. A worker that reports another hash runs another file. Items of other operations, which are rows,
pages and records a workflow passes on, do not carry it. Without a policy, nothing carries it.

## When the policy is not valid

Then no RPA operation runs on that process, whatever the workflow. The node stops before its first item, and the
execution fails with a message such as:

```text
policy_invalid: The instance policy in /etc/rpa/policy.json (RPA_POLICY_FILE) is not valid: the key "browser" appears twice in services (line 9, column 5). Nothing runs until it is fixed.
```

Under **Settings → On Error → Continue**, each input item gets an error item instead, with `details.code`
`policy_invalid`, the same message and, when the file could be read, `details.policyHash` (the hash of the bytes it
read, so you can tell which version of the file a worker saw).

To fix it, read the part after `is not valid:`, correct the file, and run again: the next run reads the file again.
The common causes:

| The message says | Fix |
|---|---|
| `there is no file at that path` | The path in `RPA_POLICY_FILE` is wrong, or the file is not mounted into this container. |
| `n8n may not read the file` | Let the user n8n runs as read it (and still not write it). |
| `RPA_POLICY_FILE must be an absolute path` | Give the whole path, starting with `/`. |
| `both RPA_POLICY_FILE and RPA_POLICY are set` | Remove one of them. |
| `is set but empty`, `it is empty` | Set the variable to a policy, or remove it to run without one. |
| `it starts with a byte order mark` | Save the file as UTF-8 without a BOM. |
| `it is not valid JSON: … at line L, column C` | Correct the JSON at that place: a missing comma or quote, a comment, a trailing comma. |
| `the key "…" appears twice` | Keep one of the two. |
| `unknown key "…"` | Remove it, or check its spelling and where it sits; the message lists the keys allowed there. |
| `"version" is missing`, `"version" must be the number 1` | Start the object with `"version": 1`. |
| `… must be a list`, `… must be an object`, `… must be text`, `… must be true or false` | Give that key the kind of value [the keys](#the-keys) table says. |
| `signing.trustedKeys[n] is not a usable public key` | Paste the whole public key again, or use its fingerprint. A key the node calls unusable could verify forged signatures. |
| `signing.trustedKeys[n] is neither a key fingerprint …` | Use 64 hexadecimal digits or a `BEGIN PUBLIC KEY` block, not a key ID. |
| `signing.trustedKeys[n] is a private key` | Remove it at once, and replace that key pair: list its public key or fingerprint instead. |
| `signing.required must be true or false` | Write `true` or `false` without quotes, or leave the key out. |
| `signing.trustedKeys is empty` | List at least one key, or leave `trustedKeys` out to accept every key of the credential that checks approvals. |
| `acceptHmacUntil must be a day written as YYYY-MM-DD, no later than 2027-06-30` | Write the day as `2027-03-31`, on or before 2027-06-30, or leave the key out. |
| `maxApprovalDays must be a whole number of days from 1 to 3,660` | Give a number such as `365`, without quotes. |
| `ai must be one of "off", "text", "on"` | Write one of the three in lowercase and in double quotes, or leave the key out. |
| `… names the same key as …`, `… names the same address as …`, `… repeats …` | Remove the second entry. |
| `services.…url is not an address the node can use` | Keep only the scheme, host and port: no path, query, `*` or white space. |
| `….fingerprints need a wss:// or https:// address` | Remove the fingerprints, or list the `wss://` or `https://` address. |
| `it is larger than 262,144 bytes` | Use fingerprints instead of public keys, or list fewer entries. |

## Refusals

A valid policy refuses what it does not allow before anything connects. The message starts with `instance policy:`
and names the rule. It is a configuration error of that item (see [Errors](errors.md#errors-reference)): attach
an allowed credential, or ask the n8n administrator to change the policy.

```text
instance policy: the RPA Browser credential's address wss://browser.other.example:3000 is not one of the services.browser addresses this n8n instance allows. Use an RPA Browser credential for an allowed address, or ask the n8n administrator.
instance policy: the RPA Browser credential's Endpoint URL holds a query (?) or a fragment (#), and with services.browser set it may hold only a scheme, a host, a port and a path. Remove them; the token goes in the Token field.
instance policy: the RPA Browser credential uses Local Browser, and this n8n instance allows only the browser services its policy lists (services.browser). Use an RPA Browser credential for one of them.
instance policy: the RPA Browser credential must pin one of the certificate fingerprints services.browser lists for wss://browser.example.com:3000, and it pins none.
instance policy: the RPA Queue credential's address https://queue.other.example is not one of the services.queue addresses this n8n instance allows. Use an RPA Queue credential for an allowed address, or ask the n8n administrator.
instance policy: the RPA Queue credential's address https://queue.example.com is not one this n8n instance allows: with services.control set, an RPA Queue address must be listed in services.queue of the instance policy.
instance policy: direct desktop runners are turned off on this n8n instance (desktop.direct is false), so the RPA Desktop Runner credential is not used. Ask the n8n administrator how desktop steps run here.
instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Require Signed Steps is off on this node. Turn on Require Signed Steps on this node, or have an administrator change the instance policy.
instance policy: signing.required is true on this n8n instance, so Run Steps runs only approved steps, and Allow Unsigned Writes is on in this node's Options. Turn off Allow Unsigned Writes on this node, or have an administrator change the instance policy.
instance policy: signing.required is true on this n8n instance, so it runs only approved steps, and Fill and Submit Form would submit a form with steps nobody approved. Put the form's steps into Run Steps and have them approved, or have an administrator change the instance policy.
instance policy: ai is "off", so AI repair cannot make the first version of these steps. Give the node steps to run, or ask whoever keeps this n8n instance's policy file to allow AI.
```

Under `signing.required`, a desktop run that drifts is not refused: it fails with its own code (`drift_detected`),
and its message ends with `(AI repair did not run because signing.required is true on this n8n instance, and on a
desktop a repair would act in the app with steps nobody approved: fix the steps (Import Steps, or edit them) and have
them approved)`. It sends one `policy.refuse` event with `rule: signing.required`.

`ai` refuses only that first run. Otherwise it refuses nothing: the steps run, and on a drift the message ends with
why AI repair did not run (`AI repair is off: the instance policy turns AI off (ai: "off") …`), or a failed desktop
repair says the model had the text view only because of `ai: "text"`. Neither sends a `policy.refuse` audit event.

The **Test** button of an RPA Browser or RPA Desktop Runner credential obeys the policy too, and so does the test n8n
runs when such a credential is saved: an invalid policy, an address the policy does not list, Local Browser with
`services.browser` set, or a direct runner with `desktop.direct: false` fails the test before anything connects or
starts. (n8n fills a blank secret field of the form from the stored credential, so without this a test could send the
stored token to another address.)

## Secrets that require a policy

**Require Instance Policy** is a switch on the two credentials that hold secrets: **RPA Site Login** (the user name,
password and TOTP Secret of a sign-in) and **RPA Secret Variables**. Whoever owns the credential sets it. It is off by
default, and every credential saved before the switch existed reads as off and runs as before.

With it on, the node uses the credential only on an n8n process that runs under a valid instance policy. On a process
without one (neither `RPA_POLICY_FILE` nor `RPA_POLICY` set), the item stops before any value of the credential is used,
nothing runs, and the error is:

```text
policy_invalid: The RPA Site Login credential has Require Instance Policy on, so it requires an instance policy, and this n8n process has none (RPA_POLICY_FILE and RPA_POLICY are not set). Nothing ran.
```

It is a configuration error of that item with `details.code` `policy_invalid` (under **Continue**, an error item; else the
execution fails with it). A policy that is set but not valid stops every operation before that, as above.

What it covers: every way the node reads these two credentials goes through this one check: Run Steps with browser
steps, with desktop steps (where only RPA Secret Variables applies) and with AI Repair, Import Steps and its try, and
Sign Steps, which reads the Site Login's sites. Sign Steps' **Check Only** never reads the Site Login, so it still
answers. The credential's own **Test** button and the test n8n runs on save check only the form of its fields and send
nothing anywhere; they report whether the switch is on (`Require Instance Policy: on.`) but do not enforce it.

What it does not do: n8n hands a node a credential as a whole, decrypted, so the node receives the data and looks at
the switch first; it then drops the data, and no value of it is used, typed, masked into a log or sent anywhere. Nor
does it stop someone who can edit the workflow from attaching another Site Login of their own: they then use their own
secret, not yours. Use it with a policy on every process that runs workflows, so a worker started without the file
cannot use the secret.

## Services that require a policy

The node sends the policy hash of the policy it runs under with every session it opens on a browser service in
**Browser Server** mode (the `X-RPA-Policy-Hash` request header, next to the token) and with every run through RPA
Control. Without a policy it sends none. Two settings make the services refuse a caller that sends none, so an n8n
process started without the policy file reaches no browser and no machine:

| Service | Setting | Without a hash |
|---|---|---|
| RPA Browser (its gate) | `BROWSER_GATE_REQUIRE_POLICY=1` (`0` or unset: off). Helm: `requirePolicy: true`; Terraform: `require_policy = true`. | The gate answers `403` (`rpa-browser policy_invalid`), after the token check, and the run fails `browser_unavailable` with the message below. |
| RPA Control | `RPA_CONTROL_REQUIRE_POLICY=1` (`0` or unset: off). Helm: `control.requirePolicy: true`. | `403` `policy_invalid` before a machine is chosen; see [Errors](errors.md#through-rpa-control). |

Both are off by default, and then the services take a caller as before, with or without a hash.

```text
The browser service at ws://browser:3000/ accepts only an n8n that runs under an instance policy (BROWSER_GATE_REQUIRE_POLICY), and this n8n process has none. Set RPA_POLICY_FILE on every n8n process that runs workflows (docs/reference/instance-policy.md).
```

**What a hash proves, and what it does not.** The hash shows that the caller says it runs under some policy, and which
one: a worker that reports another hash runs another file. The services check only that one is there (the gate also
that it has the form of a SHA-256: 64 lowercase hexadecimal digits); they do not know your policy and do not verify it.
It is not a secret: anyone who has seen it, or who computes the hash of any file, can send it. So it is not
authentication. The browser token and the RPA Control client key decide who may connect, and TLS protects them on the
way; the switch only keeps a well-behaved n8n process that lost its policy file from carrying on without it. The
services do not log the hash next to a token or key: the gate logs neither, and RPA Control keeps a worker's hash only in
the run's audit record, as declared, next to the id and name of the client key (never the key).

## Audit events

With the `audit` key, the node sends an event for every approval, rejection, re-signing, import, run, item of a quick
operation and policy refusal to an HTTPS receiver, signed like RPA Control's own, and so do the `keys` commands for
each key they make or change ([Events of the RPA node](audit-events.md#events-of-the-rpa-node) lists them, with the
fields, the delivery and how to check the signature). Three keys, and nothing else to set:

```jsonc
{
  "version": 1,
  "audit": {
    "url": "https://siem.example.com/rpa",
    "hmacKeyFile": "/run/secrets/rpa-audit-key",
    "required": "approvals"
  }
}
```

- The node reads the key file each time it reads the policy. A key file that is missing, unreadable, empty or shorter
  than 32 characters makes the policy not valid (`audit.hmacKeyFile: …`), so no RPA operation runs until it is fixed:
  a policy that asks for events never runs without them by mistake. The messages name the key, never its content.
- Give the key file the same care as the policy: readable by n8n, writable only by an administrator. Whoever holds the
  key can make events the receiver accepts.
- `required` makes Sign Steps (`approvals`: approvals, rejections and re-signings), Run Steps and the quick operations
  that drive a browser (`runs`), or both (`all`) wait up to 5 s for the receiver to accept the action's event. An
  approval or a re-signing that is not accepted is not stored, and a run or an item that is not accepted does not
  start; the message names the receiver's host and what to check
  ([the table](audit-events.md#events-of-the-rpa-node)). Without `required`, an event that cannot be delivered never
  fails an action: it is counted, and the receiver sees the count.
- What `required` costs: `approvals` adds one request to the receiver per decision, waited for (up to 5 s). `runs`
  adds two per Run Steps item, one before it starts and one after it ends, and one per item of Screenshot, Get Page,
  Save as PDF, Extract Data, Fill and Submit Form or Download File before it starts, each waited for (up to 5 s), so a
  run of many items takes that much longer, item by item.
- Events wait in the memory of the n8n process that made them, so events still waiting when that process stops are lost,
  unless `required` covers that action.

**Through RPA Control.** With `clientKeyFile` in place of `hmacKeyFile`, the events go to RPA Control, which keeps them
in its database until its own audit delivery has delivered them ([Through RPA Control](audit-events.md#through-rpa-control)):

```jsonc
{
  "version": 1,
  "audit": {
    "url": "https://rpa.example.com",
    "clientKeyFile": "/run/secrets/rpa-audit-key",
    "required": "approvals"
  }
}
```

- The key file holds an audit key as `control key create --audit` printed it, the address included: `rpa_ck_…@rpa.example.com`.
  An audit key posts audit events and nothing else, and a client key for pools or queues does not post them. The node
  reads the file each time it reads the policy; a key file that is missing or unreadable, that holds something else,
  or whose key belongs to another address than `url` makes the policy not valid (`audit.clientKeyFile: …`), naming the
  key, never its content.
- `url` is RPA Control's address alone (`https://host` or `https://host:port`). With `services.control` or
  `services.queue` set, it must be one of the addresses those lists hold (with `https://` or `wss://`), or the policy
  is not valid; a certificate fingerprint listed for it there must be in the chain the service shows.
- `required` waits up to 5 s for RPA Control to store the event. Revoking the audit key, or letting 100,000 of its
  events wait for delivery in RPA Control, stops what `required` covers.
