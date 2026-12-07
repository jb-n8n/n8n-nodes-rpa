# Scaling

**For:** the person who operates RPA. **What:** what scales and what waits, what to do when n8n scales and the browser service or the Windows machines do not, where work queue items wait in RPA Queue, the browser service at a fixed size or on demand, and pools of Windows machines that follow demand.

This page gives the order in which you decide things. The reference pages it links hold the details.

## What scales, and what waits

Three things carry RPA runs:

- **n8n's own workers.** n8n scales them. Each worker runs a number of executions at once.
- **The browser service.** It runs outside n8n. Each replica takes a number of browser sessions, and a browser run
  holds one session from its first step to its last.
- **Pools of Windows machines.** They run outside n8n. A machine runs one run at a time. When a run ends, the machine
  takes the next waiting run within a few seconds: its runner first closes the apps of the run that ended, and stops
  an app that has not closed after 3 seconds (an app that asks to save its changes, for example).

A run that finds nothing free waits:

- A browser run waits up to **Options → Wait for a Free Browser Session (Seconds)**: 300 by default, at most 600. Its
  **Max Seconds** starts once it has a session.
- A desktop run through RPA Control waits up to **Wait for a Free Machine (Seconds)**: 300 by default. The wait and the
  run together last at most 600 seconds.

When the wait ends with nothing free, the run fails `busy` and nothing was written. Its `details.cause` is
`no_free_session` or `no_free_machine`.

A run that waits holds its n8n worker slot for as long as it waits. More n8n workers never add sessions or machines.
They start more runs, and those wait for the same sessions and machines. See
[Workers and long runs](../reference/operator.md#workers-and-long-runs) and [Capacity](../reference/capacity.md).

Work in a work queue waits somewhere else: in RPA Queue. Each queue feeds the browser service or one Windows pool, and
each of those has a limit on runs at once that you set. RPA Queue hands out an item only while fewer items are in
progress than that limit. The rest stays in the queue. It holds no n8n worker, and it is not an n8n execution yet. So
n8n's own autoscaler, which follows the executions waiting in n8n's queue, stays quiet for this backlog. That is on
purpose: more n8n workers would not run it sooner.

## When n8n scales and the browser service or the machines do not

This is the usual setup. n8n runs in queue mode and adds workers when its queue grows. The browser service has a fixed
size, or the Windows machines are a fixed set, down to one physical machine. A bot runs only when a browser session or
a machine is free, so more n8n workers do not make the bot work faster.

There are two queues, and they hold different things:

| | n8n's queue | RPA Queue |
| --- | --- | --- |
| Holds | Executions that have started | Work items that have not started |
| Waits for | A free n8n worker | A free place at the browser service or in a Windows pool |
| Who sizes it | n8n. It adds workers when this queue grows | You, with one number for each thing fed: the limit on runs at once |

You size and watch RPA Queue. n8n's queue is n8n's own, and with the three steps below it stays short.

1. **Put the bot work in a work queue.** Make a queue in RPA Queue that feeds `browser` or `pool:<name>`. The workflow
   that receives the work (a webhook, a schedule, a form) only adds an item and ends: the pattern `queue-add-items`. A
   second workflow starts with the RPA Queue Trigger and runs the bot: `queue-work-items-browser` or
   `queue-work-items` ([Many items and long work](long-work.md#work-queues)).
2. **Set the limit on runs at once to what you have.** For a browser service at a fixed size, its replicas times the
   sessions of each. For a pool, its machines. For one machine, 1. You give the limit when you make the first queue
   that feeds the thing, and `control feeds set browser --limit <n>` or `control feeds set pool:<name> --limit <n>`
   changes it.
3. **Send every run of that browser service or pool through its queues.** A run that a schedule or a webhook starts
   directly takes a session or a machine that the limit counted on.

What happens then:

- A burst waits in RPA Queue as items. At most the limit are in progress.
- n8n starts an execution only for an item that RPA Queue handed out, so it runs at most the limit of them. The backlog
  is not in n8n's queue, and n8n adds no workers for it.
- The executions that add the items are short, and they do pass through n8n's queue. A burst of them is a spike of a
  few seconds there. An autoscaler that reacts to so short a spike adds a worker for it, and none for the backlog.
- An execution that starts finds a session or a machine free. It does not hold an n8n worker while it waits.
- When n8n has fewer free worker slots than the limit, the executions wait in n8n's queue and n8n adds workers. That is
  the case its scaling is for, and it needs nothing from you.
- When the fixed size is too small for the load, the alert `RPAQueueAtLimit` says so
  ([Monitoring](../reference/monitoring.md#rpaqueueatlimit)). Add sessions or machines and raise the limit. More n8n
  workers change nothing.

Without a work queue, each run takes an n8n worker slot first and waits there for a session or a machine. When runs
arrive faster than the bots finish them, this happens:

1. The waiting runs fill n8n's workers, and n8n's queue grows.
2. n8n adds workers. They start more runs, and those wait for the same sessions and machines.
3. A run that waited its whole wait fails `busy`. Nothing was written, and the work is not kept anywhere.

So start a bot directly only for work that arrives more slowly than the bots finish it. Put everything else in a queue.

### What a burst did in a test

A test ran this on a real n8n in queue mode. 60 jobs arrived at once for a bot of about 10 seconds. The browser service
had 4 sessions and stayed at 4. n8n started with 2 workers of 5 executions each. **Wait for a Free Browser Session** was
60 seconds.

| How the burst was started | n8n workers | Jobs done | Jobs failed `busy` | Longest wait for a session |
| --- | --- | --- | --- | --- |
| Directly, n8n at a fixed size | 2 | 57 | 3 | 60 s |
| Directly, n8n adds workers | 2 to 6 | 50 | 10 | 60 s |
| Work queue with the limit 4, n8n at a fixed size | 2 | 60 | 0 | under 1 s |
| Work queue with the limit 4, n8n adds workers | 2 to 3 | 60 | 0 | under 1 s |
| Work queue with the limit 10, above the 4 sessions | 2 | 60 | 0 | 60 s |

- **More n8n workers made it worse.** With 6 workers, 30 runs were in flight for 4 sessions, and 10 of the 60
  jobs failed `busy`. Their work was kept nowhere.
- **A freed session goes to the waiting run that asks next, not to the one that waited longest.** So a run can fail
  `busy` while runs that started later get through. The wait for a browser session has no order.
- **A run that failed `busy` can look like a success in n8n.** With the node's error output on, n8n lists the execution
  as succeeded. Connect the error output to something that acts on it.
- **Through a work queue with the limit at the sessions, every job was done and no run waited.** The burst took
  150 seconds, which is what 60 bots of 10 seconds take on 4 sessions.
- **n8n's queue held only the 60 short executions that add the items.** They were gone from it within 3
  seconds. With scaling on, that spike added one more worker, and the backlog added none.
- **A limit above the sessions brings the waiting back.** With the limit 10, runs waited for a session inside a worker
  slot again, up to 60 seconds. A run that is refused `busy` there defers its item, so the work is kept and
  done later, but the burst takes longer (182 seconds here).

The same burst was sent to a pool of 2 Windows machines that stayed at 2. The machines were simulated, the bot took 10
seconds, and **Wait for a Free Machine** was 60 seconds for the runs started directly.

| How the burst was started | n8n workers | Jobs done | Jobs failed `busy` | Longest wait for a machine |
| --- | --- | --- | --- | --- |
| Directly, n8n at a fixed size | 2 | 60 | 0 | 45 s |
| Directly, n8n adds workers | 2 to 6 | 30 | 30 | 60 s |
| Work queue with the limit 2, n8n at a fixed size | 2 | 60 | 0 | under 1 s |
| Work queue with the limit 2, n8n adds workers | 2 to 3 | 60 | 0 | under 1 s |

- **RPA Control gives a free machine to the run that waited longest.** So with 2 workers every run got a machine, after
  up to 45 seconds inside its worker slot. With 6 workers the line was longer than the wait, and 30 of the 60 jobs
  failed `busy`.
- **Through a work queue with the limit at the machines, every job was done and no run waited.**
- **Machines that were off for the first minute.** With pool following on, RPA Queue handed out nothing while they were
  off, and no attempt and no deferral was spent. Without it, items were handed out, 2 runs were refused after their
  wait and their items deferred. Every job was done either way.
- **Following a pool costs a little time.** RPA Queue learns that a machine is free again at its next read of the pool,
  so the next item starts a second or two later. With bots of 10 seconds the burst took about 8% longer. With bots of
  minutes it does not show.

The numbers are from one test on one machine. The whole tables, and what the test does not cover, are in
[Capacity](../reference/capacity.md#n8n-in-queue-mode-with-bots-at-a-fixed-size).

For Windows machines that are off part of the day and that no tool starts, turn on following the pool's machines. RPA
Queue then hands out nothing to the pool while its machines are off, and the items wait untouched
([One machine that is not scaled](#one-machine-that-is-not-scaled)).

## Work queues for bursts

For work that comes in bursts, put it in a work queue and let a workflow work it at a fixed rate. The patterns
`queue-work-items` (desktop steps) and `queue-work-items-browser` (browser steps) build that workflow. The queue's
limit on runs at once says how many items run at the same time, across every queue and workflow that feeds the same
browser service or pool: keep it at or below the machines or sessions you have. **Items at Once** on the trigger is 100
in the patterns, so the limit decides. An item that finds no free machine or session is deferred and tried again later,
and after 30 deferrals a person reviews it. See [Many items and long work](long-work.md#how-many-items-at-once). When
RPA Queue follows a pool's machines, it hands out no item of that pool while no machine can take it, so the item waits
instead ([One machine that is not scaled](#one-machine-that-is-not-scaled)).

The queues live in RPA Queue. A queue names what it feeds when you make it: `browser` or `pool:<name>`. The first
queue that feeds a thing sets its limit on runs at once, and every queue that feeds it shares that limit. Set it to
what the thing runs at once at its largest: for the browser service its most replicas times the sessions of each, for
a pool its machines ([Make a queue key](../install/rpa-queue-kubernetes.md#5-make-a-queue-key)).

In a burst, the backlog waits in RPA Queue as items. At most the limit are in progress, so the queues never ask the
browser service or the pool for more runs than the limit. The **Items at Once** of each workflow caps its share below that.
The dashboard's **RPA Queue** row shows the limit, the items in progress and the demand (in progress plus ready) of
each thing the queues feed ([Monitoring](../reference/monitoring.md#rpa-queue)).

How fast a requester gets its answer in a burst is decided in n8n. A request that adds an item is an n8n execution,
which in queue mode runs on a webhook pod and a worker before it reaches RPA Queue. The add itself is a small part of
that time. Give n8n's webhook and worker pods the CPU for the burst you expect, and keep two workers running: a worker
at its CPU limit, or one that is still starting, answers slowly.

## The browser service

The browser service runs at a fixed size or scales on demand.

- **Fixed size.** On Kubernetes, `autoscaling.mode: none` and the chart's `replicas`. On Amazon ECS, the same value for
  `min_tasks` and `max_tasks`.
- **On demand.** The service scales on sessions in use plus runs waiting, over capacity. On Kubernetes, KEDA reads this
  figure from Prometheus (`autoscaling.mode: keda`). On Amazon ECS, target tracking reads it from the CloudWatch metrics
  that each replica writes. Without Prometheus, the chart scales on CPU instead (`hpa-cpu`), and CPU does not show
  runs that wait.

The runs that wait need no setting of yours. A waiting run asks again about once a second, and the service counts
each busy answer, so the count of busy answers is about the number of runs waiting.

How long a scale-out takes:

- **Kubernetes.** With room on the nodes, a new pod usually serves within a few minutes. The default wait of 300 seconds
  covers that. When the cluster must add a node first, it takes longer: raise the wait, up to 600 seconds.
- **Amazon ECS.** Several minutes, which can be longer than the default wait. Set the wait to 600 seconds on the nodes
  whose runs should wait for a new task.

The most sessions the service holds is its maximum number of replicas times the sessions of each, 40 by default. On a
light test page, a session used about a quarter of a GiB of memory and 0.4 of a CPU, and the defaults of 4 sessions on
2 CPUs and 4 GiB fit them ([Capacity: Browser service](../reference/capacity.md#browser-service)). Measure your own
sites before you change the defaults.

With work queues that feed the browser, the limit on runs at once and the autoscaler's ceiling belong together. Set
the limit to that most sessions: `autoscaling.max` times `sessionsPerReplica` in the chart, `max_tasks` times
`sessions_per_task` on Amazon ECS (with a fixed size, its replicas times sessions). Then:

1. RPA Queue hands out items up to the limit.
2. Runs that start past the replicas running now find every session in use, and wait for one at the browser service.
3. Those waiting runs are what the autoscaler already reads, so it adds replicas, up to its maximum.
4. Past the limit, items wait in RPA Queue, where they hold no n8n worker and no session.

The browser's autoscaler reads the browser's own sessions, never the line of items in RPA Queue. Its figure is the
sessions in use plus the runs that wait, over capacity, against `autoscaling.targetUtilization` (0.7 by default). A
limit equal to today's sessions therefore keeps the line in RPA Queue: no run ever waits at the browser, the figure
cannot go above 1, and the browser grows only until the sessions in use are the target share of its capacity, never
toward its maximum. So set the feed's limit to the sessions of the largest size the browser may scale to, as above, and
not to the sessions it has now.

Nothing new is installed for this: no other autoscaler and no other setting. When you raise the maximum, raise the
limit with it (`control feeds set browser --limit <n>`). A limit above the ceiling lets runs wait at the browser
service, holding n8n workers, instead of in RPA Queue.

Each runbook has the sizing and the scaling in full: Kubernetes ([Sizing](../deploy/kubernetes.md#8-sizing),
[Drain, evictions and scaling](../deploy/kubernetes.md#10-drain-evictions-and-scaling)) and Amazon ECS
([Sizing](../deploy/aws-ecs.md#8-sizing), [Drain and scaling](../deploy/aws-ecs.md#10-drain-and-scaling)).

## Pools of Windows machines

A pool is the machines enrolled with its name. Fixed is the default: the machines stay on, and you need nothing more.
To follow demand, a tool of yours starts machines when runs wait and stops machines that are idle.

When work queues in RPA Queue feed the pool, its backlog waits there as items, and RPA Control sees only the items
handed out. Set the limit on runs at once of `pool:<name>` to the pool's machines. Your tool then reads the pool's
demand from RPA Queue's metrics as well ([What your tool reads](#what-your-tool-reads)).

### Power machines on and off, do not create and delete them

A stopped machine keeps its identity and its enrollment. When it starts again, it connects to RPA Control as before.
That needs no enrollment token and no approval. So your tool needs no key that can enroll or revoke a machine: a
read-only key and the right to start and stop the machines are enough. A bot machine also carries its installed
applications and their licences, which a new machine would need again.

### What your tool reads

Make a read-only client key for the pool on RPA Control, with `control key create --read-only --pools finance` or
**Read-only key** in the console. It reads the machines and the capacity of its pools, and RPA Control refuses it
everything else. Your tool sends the part of the key before the `@` to RPA Control's service listener, the address
that n8n and the machines reach:

```
GET /v1/pools
Authorization: Bearer rpa_ck_…
```

```json
{ "readOnly": true,
  "pools": [ { "pool": "finance", "active": 4, "online": 3, "free": 0, "runsWaiting": 5,
               "runsWaitingForMachine": 2, "longestWaitMs": 125000 } ] }
```

| Field | What it means |
|---|---|
| `readOnly` | `true` when the key that asked is a read-only key. RPA Queue takes a read-only key only: with any other key it hands out nothing to the pool and says why. |
| `active` | The pool's machines with the status `active`, on or off. Those not online are the ones your tool can start. |
| `online` | Machines connected now. A machine you stopped is not online. A draining machine is. |
| `free` | Online machines with no run and none reserved for one. A draining machine is not free. |
| `runsWaiting` | Runs waiting now for a machine of the pool. |
| `runsWaitingForMachine` | Of those, the runs that asked for one machine by name. Only that machine serves them. |
| `longestWaitMs` | How long the run that has waited longest has waited, in milliseconds. `null` when none waits. |

With two RPA Control replicas, the one that does not lead answers `503 not_leader`: behind a Service, about half of
the first tries reach it. Ask again on a new connection a quarter of a second later, as the RPA node does, and the
next try most likely reaches the leader. `GET /v1/machines` with
the same key lists each machine with `online` and `busy`. [Pool capacity](../reference/rpa-control-protocol.md#pool-capacity)
has the whole answer.

A person reads the same numbers in the **Pools** table on the console's **Machines** page, and with `control pools`.

`runsWaiting` counts only runs that already wait for a machine. When work queues feed the pool, most of its work
waits in RPA Queue before it becomes a run, so read the pool's demand from Prometheus too:

```
max(rpa_queue_feeds_demand{feeds="pool:finance"})
```

Demand is the pool's items in progress plus its items ready now. The limit keeps the items in progress at or below
the pool's machines. A deferred item is left out until it is ready again, a minute or two later. Your tool sends the
query to Prometheus's HTTP API (`GET /api/v1/query`), with the access your Prometheus gives it. It needs no key of RPA
Queue and no way to its admin listener.

RPA Queue has no JSON answer of its own for demand in this release. A tool without Prometheus reads `runsWaiting` from
RPA Control alone, which sees an item only while its run waits for a machine.

When RPA Queue follows the pool's machines, it hands out nothing while no machine can take it. Then no run waits, and
`runsWaiting` stays 0 however many items are ready. A tool that starts machines for such a pool must read its demand
from Prometheus.

### Start machines

Start machines when `runsWaiting` is above 0. Start as many as wait, less those that asked for one machine by name.
Count the machines you started that are not online yet, so that the next round does not start them again.

A desktop run waits up to its **Wait for a Free Machine**, and the wait and the run together last at most 600 seconds.
So a machine you start must be online within that wait, and the time the run waited is taken from its time to run.
Measure how long one of your machines takes from its start until the console shows it **Online**. If that is too
long, keep one more machine on, or send the work through a work queue. There an item that found no machine is
deferred, tried again a minute or two later, and reaches a person only after more than half an hour. When RPA Queue
follows the pool's machines, the item is not handed out at all until a machine can take it.

### Stop a machine

Never stop a machine that only looks free. Between the moment your tool sees it free and the moment it stops, RPA
Control can hand it a run. That run then ends with an unknown outcome, and its steps may have run in part
([Through RPA Control](../reference/errors.md#through-rpa-control)). Drain the machine first:

1. Pick a machine that is online and not busy (`GET /v1/machines`).
2. On it, as an administrator or as SYSTEM, run
   `"C:\Program Files\RPA Runner\runner\RpaSupervisor.exe" drain --timeout 600`.
3. Stop the machine only when the command exits with 0.

| Exit code | Meaning | What your tool does |
|---|---|---|
| `0` | No run is in progress, and the machine takes no new one. | Stop the machine now. |
| `3` | A run did not end within `--timeout`, or the drain was cancelled. The machine takes runs again. | Leave it on. |
| `4` | The RPA Supervisor is not installed, not running, not enrolled, or did not answer. | Leave it on and tell a person. |
| `1` | The command did not run as an administrator. | Fix how the command runs. |
| `2` | Wrong arguments. | Fix the command. |

The drained machine takes no new run, and the run in progress goes on until it ends. A run through RPA Control lasts
at most 600 seconds, so `--timeout 600` covers it. The drain lasts until the RPA Supervisor starts again, so a machine
that starts again takes runs with nothing to undo. The command and its codes are in
[Uninstall](../install/windows-fleet.md#9-uninstall) on the fleet page.

### A loop that follows demand

A scheduled function or script runs this every minute, for each pool:

1. Read `GET /v1/pools` with the read-only key. When work queues feed the pool, also read its demand from
   Prometheus. On an error, change nothing this round.
2. Take `runsWaiting` less `runsWaitingForMachine`. When work queues feed the pool, take demand less the machines
   online instead, if that is more. If the number is above 0, start that many stopped machines, less the ones you
   started that are not online yet. Then end the round.
3. If no run waits, demand (when work queues feed the pool) is below the machines online, more machines are online
   than you keep on, and one of them is free, pick that one from `GET /v1/machines`.
4. Run the drain on it.
5. On exit code 0, stop it. On any other code, leave it on and log the code.
6. Never stop more than one machine a round, and never go below the machines you keep on.

To run a command on a machine, use what your platform has: AWS Systems Manager Run Command, Azure Run Command, your
management agent, or a scheduled task on the machine.

### One machine that is not scaled

Some work runs on one physical machine that no tool starts or stops. Give it a pool of its own, and a work queue that
feeds `pool:<name>` with the limit 1. Then:

- It works through its queue one item at a time: the highest priority first, then the oldest.
- While it is off, what happens depends on whether RPA Queue follows the pool's machines. Nothing is lost either way.
- **With pool following on**, RPA Queue hands out nothing to the pool while its machine is off. The items wait in the
  queue untouched: no attempt and no deferral is spent. When the machine is back, it takes the next item within
  seconds. Turn it on in [RPA Queue: install](../install/rpa-queue.md#8-follow-the-machines-of-a-windows-pool),
  [RPA Queue on Kubernetes](../install/rpa-queue-kubernetes.md#follow-the-machines-of-a-windows-pool) or
  [RPA Queue on Amazon ECS](../install/rpa-queue-ecs.md#follow-a-windows-pools-machines).
- **Without it**, RPA Queue still hands out one item at a time. The run finds no machine. With the work queue patterns
  the item is deferred, and it is ready again a minute or two later. After 30 deferrals it goes to a person.
- RPA: Operations mails the machine once it is offline for over 5 minutes, unless its pool is in **Pools that follow
  demand** ([RPA: Operations](../reference/templates.md#rpa-operations)).

### Limits

- **Creating and deleting machines with demand is not supported as an unattended loop.** A new machine enrolls with a
  token that only an RPA Control administrator makes, with the admin key or the console's `admin` role. A token lasts
  at most 168 hours and 500 machines. A machine you delete stays listed in RPA Control until you release or revoke it.
  For a rollout by hand, see [Enrollment tokens](../install/windows-fleet.md#4-enrollment-tokens).
- **Never start a copy of an enrolled machine's disk.** Every copy would claim to be that one machine
  ([Enroll at first boot](../install/windows-fleet.md#5-enroll-at-first-boot-never-image-an-enrolled-machine)).
- **A draining machine shows as Online, busy** in the console. It is online and not free in `GET /v1/pools`.
- **A stopped machine is offline.** RPA: Operations mails each `active` machine that is offline for over 5 minutes.
  Put the pool's name in **Pools that follow demand** in that workflow. Its machines are then not mailed when your
  tool stops or starts them, and every other check stays
  ([RPA: Operations](../reference/templates.md#rpa-operations)).

## What to watch

- Two alerts tell you that capacity is short. `RPABrowserRunsWaiting` fires when runs waited 10 minutes for a browser
  session. `RPAControlRunsWaiting` fires when runs waited 10 minutes for a machine. Both are in
  [Monitoring](../reference/monitoring.md#alerts), with what to do first.
- Four alerts watch the work queues. `RPAQueueAtLimit` fires when one thing the queues feed was at its limit on runs at
  once for 30 minutes with more items ready: the limit, or the capacity behind it, is too small.
  `RPAQueueNothingInProgress` fires when items were ready for 10 minutes, could run, and none was in progress: nothing
  claims them. `RPAQueueCannotFollowPool` fires when RPA Queue follows a pool's machines but could not read them for
  10 minutes while items were ready: nothing is handed out to that pool. `RPAQueueItemWaitingLong` fires when the
  oldest item of a queue that could be handed out has waited more than an hour.
- The dashboard's **Browser service** row shows sessions in use against capacity, runs waiting and the demand the
  autoscaler holds. Its **RPA Control** row shows runs waiting for a machine. Its **RPA Queue** row shows the limit,
  the items in progress and the demand of each thing the queues feed, and what each may run now
  ([The dashboard](../reference/monitoring.md#the-dashboard)).
- RPA Control's `rpa_control_runs_waiting` and `rpa_control_machines` name the pool in their `pool` label, and so
  does `RPAControlRunsWaiting`. The **Pools** table and `control pools` show the same per pool.
  RPA Queue's `feeds` label names each pool its queues feed.
- RPA: Operations mails each work queue item that goes to review, also an item deferred too often
  ([RPA: Operations](../reference/templates.md#rpa-operations)).
