# Many items and long work

**For:** someone building a bot, and the person who operates it. **What:** three ways to run work that is many items or longer than one run, and what each does when an item fails.

A run of **Run Steps** lasts at most 10 minutes, the wait for a free machine through RPA Control included, and no
setting raises it ([n8n operator reference](../reference/operator.md)). A browser run waits for a free browser
session first, up to 10 more minutes.

## Which to use

| Situation | Use | What you get |
|---|---|---|
| A few items, each a short run, browser or desktop steps | A plain loop: **Run Steps** with one input item per piece of work | Each item is its own run: its own sign-in, its own start of the app, its own time limit and result. |
| Many items in one Windows app that fit in 10 minutes together, where signing in and starting the app takes long | **One Session for All Items** on **Run Steps** | One sign-in and one start of the app for all items. It stops at the first failed item. No steps that return a file, no AI Repair. |
| More work than one execution fits, work that arrives over time or in bursts, bots that do not scale up by themselves, or work where a failed item must not run again blind | A work queue in RPA Queue | Each item is claimed under a lock and tried again by failure kind. An item that failed after a write may have gone out goes to review and is never tried again by itself. An item whose lock runs out goes to review too. |

Bots that do not scale up by themselves, and work that arrives in bursts, go through a work queue. A run that waits
for a free machine or browser session holds an n8n execution and the caller's connection while it waits. A queue
keeps the work in RPA Queue instead, and the bots take it as they become free. The workflow that adds the work can
answer at once, and **Get Queue Item** tells later what happened to it.

## A plain loop of items

**Run Steps** runs each input item as one run, one after the other: on a Windows machine, the bot user is signed in,
the app starts, the steps run and the app closes, for each item. Each run has its own **Options → Max Seconds**, at
most 600 ([Run Steps](../reference/operations.md#run-steps)).

Set the node's On Error to **Continue (using error output)**. Then a failed item goes to the error output and the
next item still runs. With On Error set to **Stop Workflow**, the first failed item stops the node, and the items
after it do not run.

## One Session for All Items

For desktop steps, the switch **One Session for All Items** on **Run Steps** runs every input item in one session on
one machine: one sign-in, one start of the app, then the steps once per item with that item's **Options →
Variables**. Each input item gets one output item, in order. The
[desktop bot guide](desktop-bot.md#one-session-for-all-items) shows how to write steps for it: they run from where the
previous item left the app, so they end where they start.

The switch takes only on or off, not an expression. It is refused for browser steps.

### What must be the same for every item

Only **Options → Variables** may differ between items. Before anything connects, the node checks each item as one run
would, and then checks that these are the same for every item:

- the steps (their hash also covers the app and how it starts)
- the approval settings: **Require Signed Steps**, the signature, **Approved By**, **Options → Name**, **Expected
  Version** and **Allow Unsigned Writes**
- **Desktop Connection**, the machine or pool, and **Wait for a Free Machine (Seconds)**
- the RPA Desktop Runner or RPA Control credential
- **Options → Max Seconds** and **Options → Timeout (Seconds)**
- the secret variables

If one differs, nothing runs, and the message names the first item that differs and what differs. An item's data
cannot send the session to another machine or another app.

### When an item fails

The session stops at the first failed item. After a failure nobody knows what the app shows: a dialog, a form half
filled, or a save that went through. So no later item runs.

- The items before it keep their results.
- The failed item fails as one run would, with `submitted: true` when a write went out.
- Every item after it fails with the code `not_started`. None of its steps ran, and `submitted` is false.

`not_started` has three other causes, and its message says which: the connection to the machine ended and could not
resume, the time left would not fit another item, or the execution was cancelled. One time limit covers the whole
session: **Max Seconds**, plus the wait for a free machine through RPA Control, at most 10 minutes in all. An item
starts only while the time left is at least what the slowest item so far took.

### Running the rest

The session does not start the app again and go on. To finish the work:

1. Deal with the item that failed. Its error item says why ([Errors](../reference/errors.md#codes)). If it has
   `submitted: true`, check in the app whether its write went through before you run it again.
2. Run the items that failed with `not_started` again, in a new execution. On the error output, they are the items
   whose `details.code` is `not_started`, each paired with its input item. Nothing of theirs was sent to the app.
3. If items often do not fit in the time, send fewer items to each execution, or put the work in a work queue.

### What it does not do

- No AI Repair: a repair starts the app afresh in a run of its own. It is refused before anything connects.
- No steps that return a file (`expectFile`): the items would share one export folder, so an item could get an
  earlier item's file. Refused before anything connects.
- No new connection inside a session. Through RPA Control, a dropped connection that resumes goes on and sends no step
  twice. One that cannot resume ends the session: the item under way says its outcome is unknown and names the
  machine, and the items after it are `not_started`.

## Work queues

RPA Queue keeps work queues: named lists of items, each with a payload, that bots work one at a time, each item
under a lock that runs out. One workflow adds items. Another starts once per item from the **RPA Queue Trigger**,
runs its bot and completes the item. Every field is in the
[operations reference](../reference/operations.md#work-queues); what happens to an item is in the
[protocol](../reference/rpa-control-protocol.md#work-queues).

Three workflow patterns build this for you (`npx n8n-nodes-rpa workflow new --pattern <name> --bot <bot>`):
`queue-add-items` adds the work, `queue-work-items` works it with desktop steps through RPA Control, and
`queue-work-items-browser` works it with browser steps and a Site Login. Their RPA Queue Trigger and
work queue nodes use the **RPA Queue** credential. Only **Run steps** of `queue-work-items` uses RPA
Control, for its pool of Windows machines: `queue-add-items` and `queue-work-items-browser` need no RPA Control.

### Before you start

1. In the RPA Queue container, `entrypoint.sh queue-key invoices --feeds browser --limit 4` makes the queue when it is
   not there, and a client key that names it, printed alone (`rpa_ck_…@host`). A new queue names what it feeds: the
   browser service (`browser`) or one Windows pool (`pool:<name>`). The first queue that feeds it gives `--limit`, the
   most runs at once, which every queue that feeds it shares. RPA Queue hands out an item only while fewer are in
   progress, so the rest waits in the queue and not on an n8n worker. A key reaches only the queues it names. A queue
   it does not name, and a queue that does not exist, both fail `forbidden`.
2. The setup command makes the **RPA Queue** credential from it and tests it: `setup --queue <url>`, with the key in
   the environment variable `RPA_QUEUE_KEY` or in a file for `--queue-key-file`, never in a flag
   ([The setup command](../reference/operator.md#the-setup-command)). Run alone, it makes nothing else. Or make the
   credential in n8n yourself.
3. If n8n has an instance policy with `services.queue`, or with `services.control` and no `services.queue`, add the RPA
   Queue URL to `services.queue` ([RPA Queue addresses](../reference/instance-policy.md#rpa-queue-addresses)).

The queue operations and the trigger use the RPA Queue credential, and no browser.

### Add the work

**Add Queue Items** adds one queue item per input item. Give each one a **Reference**, such as the invoice number. An
add whose answer was lost is not sent again by the node, and its items fail `outcome_unknown`. Run them again: the
items the queue holds already are skipped by their reference, and come out with `added: false`. Without a reference,
an item can be added twice.

**Get Queue Item** tells what happened to an item, by its reference or by the id the add gave: its `status`, whether
it is `final` (RPA Queue does nothing more with it by itself), and the `result` or error text its bot gave. A workflow
that answers a status request uses it, and keeps no record of its own
([Get Queue Item](../reference/operations.md#get-queue-item)).

Never put a secret in a payload. RPA Queue stores it as given, hands it to every claimer and shows it to its
admins. Put the name of an n8n credential in it instead.

### Work each item

The **RPA Queue Trigger** starts the workflow once for each item. How many run at the same time is the limit on runs
at once of what the queue feeds ([How many items at once](#how-many-items-at-once)). Map the payload into **Run Steps**
with expressions, for example in **Options → Variables**.

A test run in the editor claims nothing: it shows the next item without a lock token, and Complete Queue Item refuses
it. Publish the workflow to claim items.

### How many items at once

The limit on runs at once decides. It is set when the first queue that feeds the browser service or a pool is made
(`--limit`), and changed with `control feeds set`. Every queue and every workflow that feeds the same thing shares it:
RPA Queue hands out an item only while fewer than the limit are in progress across all of them, and the rest waits in
the queue. Set it to at most the smallest of these:

- the machines of the pool, for desktop steps;
- the browser sessions of the browser service at its largest, for browser steps (with an autoscaler, its most
  replicas times the sessions of each: [Scaling](scaling.md#the-browser-service));
- the executions n8n runs at the same time for these workflows: n8n's concurrency limit (in queue mode, its workers
  times their concurrency), less what its other workflows use.

**Items at Once** on the trigger is one workflow's share: the most items this workflow has in progress, 1 to 100. The
work queue patterns set it to 100, so the limit decides. Lower it only to keep one workflow below the limit, for
example to the Site Login accounts its items use, since a second run of one account at the same time fails `busy`.

Above the machines, the sessions or the accounts, a run that finds nothing free is refused `busy`, and nothing runs
for its item. Desktop steps wait up to **Wait for a Free Machine** first, browser steps up to **Wait for a Free Browser
Session (Seconds)** (300 by default, at most 600). The work queue patterns defer a `busy` refusal (`queue-work-items`
waits at most 30 seconds for a free machine first), and after 30 of them RPA Queue sends the item to a person
([A run refused for lack of capacity](#a-run-refused-for-lack-of-capacity)). Above n8n's executions, an item waits in
n8n's own queue before its execution starts. Its lock runs from the claim, so an item that waits there past its
**Lock Time** goes to `review`, although nothing ran.

### Complete every item

Every item a workflow claims must reach **Complete Queue Item**, on success and on failure. Set On Error to
**Continue (using error output)** on the nodes after the trigger, and send that output to Complete Queue Item as a
System Failure.

| Outcome | When | What RPA Queue does |
|---|---|---|
| **Done** | The bot did the work. | The item is `done`. |
| **Business Failure** | A rule of the business refuses the item, for example a check after Run Steps. | The item is `failed`. It is final and never tried again. |
| **System Failure**, nothing written | Something broke, and the bot says nothing was written. | The item goes back to the queue while it has attempts left, 3 in this version. Then it is `failed`. |
| **System Failure**, a write may have gone out | Something broke, and a write may have left. | The item goes to `review`, where a person decides. It is never tried again by itself. |
| **Defer Queue Item**, refused for lack of capacity | Run Steps was refused before it ran, because every machine of the pool, every browser session, the desktop runner or the Site Login account was in use (`busy`), and nothing was written. | The item is `deferred` until **Defer Until**, then `new`. Its attempt is given back, so this never makes it `failed`. Its `deferrals` count goes up by one. |

**What "nothing written" means.** A Run Steps error item has `details.nothingWritten: true` only when the node knows
that nothing was written: the item was refused before its run, or the run failed before any write left and its
outcome is known. In every other case the field is absent, as after a run that may have written, or whose connection
ended mid-run.

**Why A Write May Have Gone Out is on by default.** Its default is `{{ $json.details?.nothingWritten !== true }}`: on,
unless the item that comes in says nothing was written. A second run of a write can do it twice, such as a payment
sent twice. An item a person looks at costs less. So the node tries an item again only when it knows nothing was
written. Turn it off by hand only when you know the same.

A complete whose answer was lost is sent again, up to 3 times in all, and RPA Queue applies it once; one answered
with a server error is sent again for up to 15 seconds. When none was answered, or a complete sent again is answered
`lock_lost` (the first may have been recorded, and the item gone on since), the item fails `outcome_unknown`: do not
run its work again from this execution ([Errors](../reference/errors.md#work-queues)).

### A run refused for lack of capacity

When nothing can take a run, **Run Steps** refuses it before it starts: its error item has `details.code` `busy` and
`details.nothingWritten: true`. Through RPA Control that is a pool with no free machine within **Wait for a Free
Machine** (`details.cause` `no_free_machine`). On the browser it is no free browser session within **Wait for a Free
Browser Session (Seconds)** (`details.cause` `no_free_session`), or a browser service that is shutting down when the
wait ends. With a Site Login, it can also be another run of the same account. Sent to Complete Queue Item as a System
Failure, it counts an attempt, so three such refusals make an item `failed` whose work never ran.

The `queue-work-items` and `queue-work-items-browser` patterns send it to **Defer Queue Item** instead, which gives
the attempt back. Each deferral waits 60 seconds plus up to 60 more at random, so items refused together do not come
back together. RPA Queue takes a **Defer Until** 30 seconds ahead of its own clock at the least, so a minute leaves
room for a clock that differs. Do the same in a workflow of your own, and send every other error to Complete Queue
Item.

`browser_unavailable` is not deferred: it says that the RPA Browser credential is wrong or that the browser service
cannot be reached, which waiting does not fix. It is a System Failure with nothing written, so it counts an attempt,
and an outage shows as items that run again and then fail.

### Past the limit: a person decides

RPA Queue counts each defer of an item in its `deferrals`, which every claim hands out with the item. A claim, a
complete and an extend keep the count. A person's **Run it again** (a resolve to `new`) sets it back to 0, so the item
gets its whole number of deferrals again.

**Defer Queue Item** has **Send to Review After (Deferrals)**: when the item was deferred that often already, RPA
Queue does not defer it again. It puts the item in `review` with its own reason, `deferred`, and gives the attempt
back, because nothing ran. The node's output then has `status` `review`. RPA Queue sets no limit of its own: the
workflow names it, and 0 (as the field comes) means never.

The patterns set it to 30 on **Defer a minute or two**. With the waits above, 30 deferrals are more than half an hour
without capacity. A higher number waits longer before a person hears of it. A lower one sends items to a person after
a short peak of work. The number is `MAX_DEFERRALS` in the pattern's code.

A person finds the item where they find every item in review ([Review: who decides](#review-who-decides)), and each
place says what happened:

- the console's **Queues** page shows **Deferred too often: nothing ran on its last try**, with 30 in its
  **Deferrals** column. Its resolve page says that the workflow deferred it 30 times because no machine or browser
  session was free and then gave up, and that there is nothing to check in the target system first;
- **List Review Items** gives `reason: "deferred"` and `deferrals: 30`;
- the mail of **RPA: Operations** says that its workflow deferred it 30 times, that nothing ran on its last try, and
  that there is nothing to check before `new` runs it again;
- the audit event `queue.item.review` has `reason: "deferred"` and `alert: true`.

Once a machine or browser session is free, resolve it to **new** to run it again.

The console's **Queues** page also counts the queue's ready and deferred items and shows how long the oldest ready
item has waited; RPA Queue's metric `rpa_queue_items` counts items by status too. Counts of `new` and
`deferred` items that do not go down while no item becomes `done` mean that nothing is free. To see which pool is
short, open the **Pools** table on the console's **Machines** page, or run `control pools`: for each pool it shows the
active machines, how many are online and free now, how many runs wait for one of its machines and how long the longest
of them has waited. A pool with runs waiting and no machine free needs more machines, or machines that come online.
[Scaling](scaling.md) shows how a pool can start machines when runs wait and stop them when they are idle.

A pool that no machine has enrolled in yet is another matter: RPA Control does not know it, the run is refused as a
configuration error (`forbidden`), and the pattern fails the item after its three tries. Enroll the pool's first
machine before the workflow that works the queue is published. When RPA Queue follows the pool's machines, it hands
out nothing to such a pool, so its items wait in the queue, and `control feeds list` says that RPA Control's answer has
no such pool ([Scaling](scaling.md#one-machine-that-is-not-scaled)).

### Long items: extend and defer

Treat one queue item as one piece of work that ends in under an hour: claimed, worked and completed.

- **Lock Time (Seconds)** on the trigger (or on Get Next Queue Item) is how long the item stays locked: 900 by
  default, up to 3,600. Set it for the longest item you expect, the wait for a free machine included. RPA Queue
  grants at most its queue's lock, 3,600 seconds, and the item says what was granted in `lockSeconds`
  ([Claiming items](../reference/rpa-control-protocol.md#claiming-items)).
- **Extend Queue Item Lock** sets the lock again from now, up to 3,600 seconds: for example before a slow node that
  comes after Run Steps. Extend before the lock runs out. A lock that ran out cannot be extended: the extend fails
  `lock_lost`. Run Steps with **Keep Queue Item Locked** on does this by itself while it runs (below).
- **Defer Queue Item** gives the item back, not to be claimed before **Defer Until**, for example while a system it
  needs is closed. The attempt is given back too, and the item's `deferrals` count goes up by one. With **Send to Review
  After (Deferrals)**, an item deferred that often already goes to `review` instead
  ([Past the limit](#past-the-limit-a-person-decides)). Every defer counts toward the same number, whatever its reason.

An item whose work outlasts its lock goes to `review`, whatever its attempts. Nobody reported a result, so a write may
have gone out, and the item may still be at work on a slow machine. Work that takes longer than an hour belongs in
several queue items.

**Run Steps keeps the item locked.** With **Keep Queue Item Locked** on, Run Steps sets the item's lock to 2 minutes
from now as it starts, before it waits for a free machine or browser session. It renews the lock every 40 seconds
while it waits and runs, and once more when it ends. It needs **Item ID**, **Lock Token** and the RPA Queue
credential, and it does not work with **One Session for All Items**. When RPA Queue answers a renewal `lock_lost`, the
run stops at once and the item fails `lock_lost`. That item never says nothing was written, so Complete Queue Item
leaves it in `review` for a person. Any other failed renewal, such as no answer or a server error, does not stop the
run: the next renewal tries again.

The patterns set the lock this way. `queue-work-items` and `queue-work-items-browser` have no Extend step: their
**Run steps** has Keep Queue Item Locked on, with the trigger's item, its lock token and the RPA Queue credential. What
that means when something goes wrong:

- **A worker lost while Run steps works.** Nothing renews the lock, so it runs out about 2 minutes after the last
  renewal. RPA Queue puts the item in `review`, where a person decides, and its place in the queue's limit is free
  again.
- **A worker lost before Run steps starts.** Nothing has renewed the lock yet. It runs out at the trigger's **Lock
  Time (Seconds)**, 900 seconds unless you change it, and the item goes to `review`.
- **The nodes between Run steps and Complete.** The last renewal gives them 2 minutes to reach Complete Queue Item. A
  node you add there that can take longer needs an **Extend Queue Item Lock** before it.
- **RPA Queue unreachable for more than 2 minutes while runs are in progress.** Their locks run out. Once RPA Queue is
  back, those items are in `review`, and a person decides each.

A run that finds no free machine or browser session defers the item ([A run refused for lack of
capacity](#a-run-refused-for-lack-of-capacity)). `queue-work-items` waits at most 30 seconds for a free machine first.

**Waiting in n8n and the resume address.** When a workflow waits for a person or a system with n8n's own Wait or Send
and Wait, n8n builds the resume address from its webhook address (`N8N_WEBHOOK_URL`). RPA Queue and RPA Control never
call that address, and RPA has no setting for it. If something that runs inside the cluster must resume a waiting
execution and n8n's public address is not reachable from there, it can send the same request to n8n's webhook Service
inside the cluster, with the same path after the host, in place of the public base.

### Review: who decides

An item is in `review` after a System Failure where a write may have gone out, after a defer that found it deferred as
often as **Send to Review After** allows ([Past the limit](#past-the-limit-a-person-decides)), or when its lock ran
out. RPA Queue never moves it on by itself, with one exception: the workflow whose lock ran out can still complete it with its lock
token ([Statuses](../reference/rpa-control-protocol.md#statuses)).

A person finds it in the mail **RPA: Operations** sends once for each item that goes to review, with **List Review
Items** ([List Review Items](../reference/operations.md#list-review-items)), on the console's **Queues** page, where
a queue's **In review** count opens its items in review ([The pages](../install/rpa-control-console.md#the-pages)), or
with `control items <queue> --status review` ([See the line](../reference/operator.md#see-the-line)). Each of them says
why the item is in review: `submitted`, `deferred` or `lock_expired`. None of them shows the payload, the result or the
error text. With the admin key, the admin API's item route reads all three (`GET /v1/admin/items/<id>`), and its list
of a queue's items shows the error text and the reason (`GET /v1/admin/queues/<queue>/items?status=review`).

An RPA Queue administrator then checks in the app or system whether the write went through, and decides: **done**
when the work was done, **failed** when it must not be done, or **new** to run it again, so a write that went out may
be made twice. There are three ways, each recorded as `queue.item.resolve`:

- the console's **Queues** page: **Resolve** on the item's row, for the `admin` role only;
- the command `control item resolve <id> --to new|done|failed`;
- the admin API with the admin key: `POST /v1/admin/items/<id>/resolve` with `{"to": "done"}`
  ([Admin API](../../images/control/README.md#admin-api)).

### Track a job and tell who asked

RPA has no notifier. n8n does the tracking and the telling, so you choose where a job is tracked and who is told.

**Tell the requester.** In `queue-work-items` and `queue-work-items-browser`, every end of an item leads to **Is this
the end?**: **Complete done**, **Complete business failure**, **Complete system failure** and **Defer a minute or
two**. It reads `final` from RPA Queue's answer. When RPA Queue does nothing more with the item by itself (`done`,
`failed` or `review`), **What to tell** gathers the item's `queue`, `id`, `reference`, `status`, `failureKind`,
`result` (what the steps read, when the run gave data), `error` and `payload`. **Tell the requester** then hands them
to a workflow you pick, such as one that sends a chat message, a mail or a ticket. It is an Execute Workflow node that
ships turned off, with no workflow chosen: pick yours and turn it on. It does not wait for that workflow. When that
workflow fails, or none is chosen, the item's outcome stands, because Complete or Defer recorded it before. An item
that goes back to the queue to run again tells nobody yet: its last run does. After that, **A system failure?** ends
the execution as failed after a system failure, as before.

**Take a request and answer at once.** The `queue-submit-and-status` pattern has two webhooks, both behind a Header
Auth credential:

- **Submit** (POST) adds the body's `payload` with the body's `reference`, or the execution's id when it has none, and
  answers 202 with `{ id, reference, added }`. A reference the queue holds already answers with that item's id and
  `added: false`, so a request sent twice adds one job. The answer says nothing of where the item is: Status tells
  that. When the add fails, it answers 503 with a code and no detail, and the execution fails, so it shows in
  Executions. An answer that is not one of these (n8n answers 500 when the worker that ran the execution was lost)
  does not say whether the job was added. Send the same request again with the same `reference`, which is why a
  requester sends a reference of its own: the job is added if it was not, and the answer says `added: false` if it
  was.
- **Status** (GET, `?reference=`) reads the item with **Get Queue Item**, its payload left out, and answers 200 with
  `{ reference, status, final, failureKind, result }`, 404 when the queue holds no such item or no reference was
  given, or 503 when RPA Queue could not be asked. After a 503 the execution fails, so it shows in Executions.

No answer holds the payload or an error text. The work is done or failed only once `final` is `true`. An item in
`review` is `final` too: nothing more happens to it by itself, and a person decides next
([Review: who decides](#review-who-decides), and "When a person decides" below).

**Keep your own record only if you need one.** RPA Queue keeps every item's status, so a status page can ask it, and
you need no tracking store. If you keep one anyway (a Data Table, a database), key it by the reference. Write its
first row before the add, or write none: a free bot claims an item within a second of the add, so a row written after
it can come too late. One write when the job is finished, from the workflow that **Tell the requester** calls, is then
enough. n8n's Postgres credential has no field for a CA certificate, so it cannot check a server certificate that a
private CA signed.

**Wait for the result in the asking workflow.** When the workflow that adds must answer with the outcome, such as a
form that shows it, let it wait and ask. After **Add Queue Items**, a **Wait** node of a few seconds leads to **Get
Queue Item** by the reference, then to an **If** on `{{ $json.final }}`. False goes back to the Wait, true goes on to
the answer. Count the rounds, and after the time you choose answer that the job is still in the queue. Never put a
secret or an n8n resume address in a payload: RPA Queue stores the payload as given, hands it to every claimer and
shows it to its admins, and a resume address lets whoever has it continue the execution.

**When a person decides.** An item in `review` tells the requester like any final item, and **RPA: Operations** mails
the operator ([Review: who decides](#review-who-decides)). When an administrator's decision later ends it, or an
administrator cancels an item that waits, no workflow runs for that item, so **Tell the requester** does not run. The
status lookup shows how it ended: `done` or `failed`, with `final` `true`. A tell workflow that is sent an item in
`review` can say that a person decides, and point to the status lookup.

### The limits that matter

The [protocol's limits](../reference/rpa-control-protocol.md#limits-1) are the contract. The ones a builder meets
first: a payload or a result of at most 256 KiB, an error text cut at 8,192 characters, at most 100 items per add
(the node splits larger adds), 3 attempts and a lock of at most 3,600 seconds. One client key serves about
100 published queue triggers ([RPA Queue Trigger](../reference/operations.md#rpa-queue-trigger)).

### One Session for All Items and a queue

The RPA Queue Trigger starts one execution per item, so One Session for All Items has one item there. With **Get
Next Queue Item** and **Max Items** above 1, a session can work several claimed items. Its error items say whether
anything was written as items run one by one do. Every `not_started` item has `details.nothingWritten: true`, so
Complete Queue Item's default gives it back to the queue. The failed item has it only when its own run wrote nothing
and its outcome is known; after a write, or when the connection ended during it, it goes to review. An item refused
before the session started (a configuration error) has it too, as a single run's refusal does: it goes back to the
queue and fails once its attempts run out. A person sees it among the queue's failed items, and in the
`queue.item.failed` event RPA Queue records.

## What the audit trail records

See [Audit events](../reference/audit-events.md).

- **A plain loop**: each item has its own `bot.run` start and end, or its `bot.refuse` when it was refused before its
  run ([Events of the RPA node](../reference/audit-events.md#events-of-the-rpa-node)).
- **One Session for All Items**: the same, one start and end per item. Every start is sent before the session
  connects, and every end after it. Both events of an item carry `session`: the session's random id, how many items
  it has, and the item's number. An item the session did not reach ends `failed` with `not_started`.
- **Work queues**: the queue operations and the trigger record no event of their own. A refusal by the instance
  policy is `policy.refuse`. The Run Steps in the workflow records its runs as above. The queue events come from
  RPA Queue alone: `queue.item.failed` when an item fails, `queue.item.review` when it goes to review (an alert),
  `queue.item.resolve` when it leaves review or an admin cancels it while it waits, and `queue.peek` when a test in
  the editor reads a queue or a workflow reads one item with its payload ([Events](../reference/audit-events.md#events)).
  No event holds a payload, a result or an error text.

## What RPA does not do

- It does not start the app again and go on inside One Session for All Items. A failed item ends the session.
- It does not try a write again by itself. A queue item that failed after a write may have gone out goes to review.
  Run Steps does not run an item again; n8n's **Retry On Fail**, if you turn it on, runs the node again, a submit
  included.
- It does not raise the 10-minute limit of a run. Long work is split into items.

## What this guide rests on

Each statement here comes from the node's code and the reference pages linked. The project's tests check the queue
operations and the trigger against a stand-in for the service, and RPA Queue's queues with its own tests. The
compatibility check moves one item through RPA Queue with a real n8n. No test runs a real Windows app through a long
session.
