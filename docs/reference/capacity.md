# Capacity

For whoever sizes RPA Control: how many machines one RPA Control held under load on stated hardware, what a connected
machine costs in memory, how long a run took to open its channel, and how long the machines took to come back after
the leader was lost; and, in [Work queues](#work-queues), how fast the work queues took and handed out items and what
a restarted database or a lost leader did to them. These are numbers of measured runs, an example of what to expect
and not a bound. Two runs of the same test on the same kind of host differ: the rates of the long phases by a few
percent, and the short phases, the slowest percentiles and the times after a failure by half or more (50 claimers
for 40 s took 468 items a second in one run and 682 in another). Read them as orders of size.

[n8n in queue mode with bots at a fixed size](#n8n-in-queue-mode-with-bots-at-a-fixed-size) is a burst of bot jobs on a
real n8n with workers, started directly and through a work queue.

How the browser service and pools of Windows machines grow with demand, and what to watch, is in
[Scaling](../guides/scaling.md).

## What was measured

The workflow `load` (`.github/workflows/load.yml`, which runs `deploy/test/control-load.sh`) on commit `f1140a14`
([run 47456759686](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47456759686)):

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner for public repositories (4 CPUs, 16 GB of memory). Everything
  ran on it: RPA Control as two replicas (one leading) behind a round-robin HAProxy, PostgreSQL 16.16, and the load
  itself. RPA Control had its defaults: a memory limit of 1 GiB and at most 8,192 connections on its service port.
- **Load.** N = 1,000 simulated machines (RPA Control's reference machine, each with its own key, on resumable data
  channels), and M = 100 runs at once through the engine's own worker side (what the RPA node runs in an n8n worker),
  spread over two client keys. First 60 s of steady load (each of the 100 workers running one run of 10 s after
  another), then 100 runs of 2 minutes and a `docker kill` of the leading replica while all 100 were in flight.
- **More machines.** The same run's job `sweep` connected 300, 1,000, 2,000, 4,000 and 6,000 machines one count after
  the other, each with 100 runs at once for 30 s, then filled the machines' share of the connections (6,144) and
  tried 20 machines more; and, on a second stack with the connection limit raised to 12,288, connected 8,000.

## The numbers

| Measure | Measured |
|---|---|
| Machines held by one RPA Control (two replicas, one leading) | 1,000 connected, all counted by the leader |
| Leader's resident memory: none connected, 1,000 connected | 79 MiB, 147 MiB |
| Memory per connected machine | about 70 KiB |
| Leader's peak memory during the runs | 172 MiB (the limit is 1 GiB) |
| Enroll 1,000 machines, 25 at a time | 14.5 s |
| Connect 1,000 machines, each after its random start delay of up to 5 s | half within 3.4 s, all within 26 s |
| Open a run's channel with 100 runs in flight (600 runs) | p50 0.6 s, p95 1.7 s, p99 2.8 s, slowest 5.1 s |
| The same, when the run's first connect reached the leader (331 runs) | p50 0.4 s, p95 1.3 s, p99 1.7 s |
| Leader killed: the other replica led after | 9.2 s |
| Machines connected again after the kill: 50 %, 99 %, all | 10.8 s, 13.9 s, 14.1 s |
| Runs in flight at the kill that finished with every step done once | 100 of 100 (each resumed its channel) |
| Lease renewals that failed, leaders that fenced themselves | none, none |

The only refusals were `503 not_leader` from the replica that does not lead; no connection was refused for any other
reason, though all 1,000 machines reached RPA Control through the one address of the balancer.

### More machines

| Machines connected | Leader's memory, idle | With 100 runs at once, at most | Open a run's channel |
|---|---|---|---|
| 300 | 99 MiB | not measured | not measured |
| 1,000 | 151 MiB | 212 MiB | p50 0.7 s, p99 3.4 s |
| 2,000 | 222 MiB | 240 MiB | p50 0.7 s, p99 3.2 s |
| 4,000 | 358 MiB | 377 MiB | p50 0.7 s, p99 3.0 s |
| 6,000 | 488 MiB | 510 MiB | p50 0.8 s, p99 3.5 s |
| 8,000 (connection limit raised to 12,288) | 608 MiB | 631 MiB | p50 0.7 s, p99 3.4 s |

Every count connected in full, every run finished, and no lease renewal failed. Connecting used a third of one CPU
on the leader at most (8,000 machines in 72 s).

| At the machines' share of the default limit (6,144 of 8,192 connections) | Measured |
|---|---|
| Machines connected; leader's memory | 6,144; 499 MiB of the 1 GiB limit |
| 20 machines more | none connected: each try was answered `429 too_many_connections` with `Retry-After` (or `503 not_leader` by the other replica) |
| Machines of the share that lost their connection meanwhile | none |
| The health command on the service port while the 20 kept trying | healthy, answered in 148 ms |
| A run started then | opened in 0.4 s and finished |
| 300 machines all busy and 100 runs waiting; 1,000 busy and 400 waiting | 0.07 CPUs on the leader; 0.09 CPUs (0.07 and 0.08 with nothing waiting) |

## What the numbers mean for sizing

- **Memory.** A connected machine costs about 70 KiB on the leader, in a straight line up to 8,000 machines, on top
  of about 80 MiB with none; 100 runs at once added 20 to 60 MiB. The memory limit is 1 GiB in the compose stack, the
  chart (`control.resources.limits.memory`) and the ECS module (`memory`): the 6,144 machines of the default
  connection limit used half of it.
- **Connections.** RPA Control accepts at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` connections on its service port
  (8,192 by default). Machines hold three quarters of them at most (6,144), so that runs, queue requests and the
  health check always find room; a machine past that share is told to try again later and does, and no connected
  machine is dropped for it. Each connected machine holds one connection, each run in flight two (the worker's and
  the machine's), each waiting connect or claim one. For a fleet larger than 6,144 machines set the limit to the
  larger of the machines divided by 0.75 and the machines plus twice the runs at once plus the connects and claims
  that wait plus 64, and the memory limit to 80 MiB plus 70 KiB a machine, with room to spare for the work queues
  (two of the largest adds at once take about 220 MiB): 8,000 machines ran at a limit of 12,288 within 631 MiB.
- **Opening a channel.** With two replicas behind a round-robin balancer, a new connection reaches the replica that
  does not lead about half the time, is answered `503 not_leader`, and is sent again 250 ms later on a new
  connection: almost half the runs needed at least one more connect, 1.8 connects per run on average. A run whose
  first connect reached the leader opened within 1.7 s (p99); the slowest of all took 5.1 s, after 7 refusals in a
  row. The extra connects took seconds of Wait for a Free Machine, not minutes. The time to open did not grow with
  the number of machines connected.
- **Runs waiting for a machine cost the leader next to nothing.** With every machine busy, 400 waiting runs used
  0.09 CPUs. Of a pool's free machines, the one whose last run ended longest ago gets the next run.
- **A machine starts at most 10 runs in any minute.** A run sent to a machine past that waits about 10 s for
  another try, and RPA Control logs `machine did not open its data channel`. Runs of a few seconds, one after
  another on few machines, reach it: the sweep's 5,959 short runs on 300 machines logged it 829 times, and every run
  finished. Bots that run for less than 6 seconds each need more machines in their pool, not faster ones.
- **Failover.** With 1,000 machines connected and 100 runs in flight, the machines were back within 15 s of the loss of
  the leader, and each run went on through the new leader without a step done twice. Section 8 of the Kubernetes guide
  has the same with one machine ([Two replicas](../install/rpa-control-kubernetes.md#8-two-replicas)).
- **A run that waits for a free machine holds an n8n worker slot for as long as it waits.** The RPA node waits inside
  its execution, up to Wait for a Free Machine (300 s by default; the wait and the run together last at most 600 s). Size n8n's workers and their
  concurrency for the runs that wait as well as the runs that run.
- **One replica serves at a time, so a second replica adds availability and no capacity.** The replica that does not
  lead answers everything on its service listener but `/healthz` with `503 not_leader`, and passes admin requests on
  to the leader. Size the leader for the whole fleet.
- **One client key holds at most 100 data channels and 100 waiting connects at once**; the next is refused with
  `429 rate_limited`. For more runs at once, give the n8n instances more than one RPA Control credential, each with a
  key of its own (the measurement used two keys of 50 runs each).
- **Enrollment tokens** have at most 500 uses: 1,000 machines took two.

## Measure your own

Run the workflow `load` from the Actions tab, or `deploy/test/control-load.sh` on a host with Docker (after
`pnpm install` and `pnpm --filter n8n-rpa-engine build`); `RPA_LOAD_MACHINES` and `RPA_LOAD_RUNS` set N and M. It
prints the table above and writes it with a JSON file of every number. It fails only when a step ran twice, two
replicas led at once, or a machine was not back within 30 s of the kill. `RPA_LOAD_SWEEP` (a list of machine
counts) runs the sweep instead, which also fails when, at the machines' share, the health command on the service port
fails or a run does not open. Not measured here: real Windows
machines on their own addresses, RPA Control and PostgreSQL on hosts of their own, more than 8,000 machines, and
more than 100 runs at once.

## Work queues

How fast one RPA Control took and handed out [work queue](../../images/control/README.md#work-queues) items, what a
backlog of a million cost, what more claimers, more queues, larger payloads and deferred items did, and what a
restarted database and a killed leader did to the items in flight. Measurements on one runner, not promises: the same
test on other hardware, another database host or another network gives other numbers. They were measured on RPA
Control, before the work queues moved to RPA Queue. RPA Queue runs the same queue code, and the test now runs RPA
Queue. The two rows about queues that feed one thing were measured on RPA Queue.

### The queue test

The workflow `queue-load` (`.github/workflows/queue-load.yml`, which runs `images/control/test/load/queue-load.sh`) on
commit `f1140a14`: its weekly phases
([run 47456763273](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47456763273)) and its limit phases
([run 47458363366](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47458363366)). The two rows about queues
that feed one thing, and the finding on them, come from the same workflow on commit `0d2c2fe4`, whose load script added
that phase ([run 47567849718](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47567849718)).

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner (4 CPUs, 16 GB of memory). Everything ran on it: RPA Control
  (one replica, two for the failover), PostgreSQL 17.11 in a container of its own, a round-robin HAProxy in front, and
  the clients. RPA Control's database pool was its default of 10 connections; a replica opens two more, for its lease
  and for its health check (12 in all).
- **Clients.** The test's own HTTPS clients with client keys made by `control key create`, through the balancer and
  over TLS, as the RPA node sends them: adds of 100 items, claims of up to 10, a complete for each item.
- **What it checks.** After every phase: no item lost, none handed out twice, none left in progress, the counts of the
  database and of the clients the same. A broken invariant fails the run; the rates and latencies are reported, not
  judged.

### The queue numbers

| Measure | Measured |
|---|---|
| Add 200,000 items in adds of 100, 8 clients on 2 client keys | 66.1 s, 3,026 items/s; an add of 100: p50 257 ms, p99 339 ms |
| One reference added by 10 clients at once, 100 times | each ended as one item |
| Drain 200,100 items: 50 claimers on 5 client keys, claims of up to 10, a complete for each | 280 s, 715 items/s |
| A claim; a complete, during that drain | p50 85 ms, p99 145 ms, slowest 2.1 s; p50 58 ms, p99 95 ms |
| Leader's resident memory during that drain; database connections | 100 MiB at most; 12 |
| 400 claims waiting at once (100 on each of 4 client keys) | leader 99 MiB before, 116 MiB while they waited; database connections 12 before and while |
| The 101st waiting claim of one client key | `429 rate_limited` |
| Waiting claims answered after their items were added | p50 0.8 s, slowest 2.1 s |
| 20,000 items whose claimers died, locked 30 s | all in `review` (20,000 audit events) 62.4 s after the claim, the first 31.6 s after; up to 3,000 a round |
| Other claims before that sweep; during it | p50 7.7 ms, p99 23 ms; p50 5.5 ms, p99 18 ms |
| 200,100 `done` items past retention | 120,000 deleted in 60 s, 10,000 a round; all within about 100 s; items in `review` kept |
| Other claims while those were deleted | p50 5.7 ms, p99 17 ms |
| A claim with 10,000 waiting; with 1,008,000 waiting | p50 15 ms, p99 25 ms; p50 17 ms, p99 36 ms |
| A `/metrics` read with 10,000 unfinished; with 1,008,000 | 158 ms; 541 ms |
| A claim right after 1,010,000 items were marked `done` (1.1 million dead row versions) | p50 40 ms, p99 272 ms, slowest 307 ms (among the first 100) |
| PostgreSQL restarted in a drain of 30,000 (one replica) | database back in 0.5 s, RPA Control leading again 2.7 s later and not restarted; no complete answered for 2.9 s at most; 30,000 `done`, none in `review` |
| The leader killed in a drain of 30,000 (two replicas) | the other led 8.7 s after the kill; no complete answered for 8.4 s at most; 30,000 `done` once, none in `review` |
| Invariants (no item lost, none handed out twice, none left in progress, counts that add up) | all held |

### At the limits

| Measure | Measured |
|---|---|
| 50, 100, 200, 400 claimers on 8 client keys, 40 s each | 682, 672, 629, 698 items/s |
| A claim at 50, 100, 200, 400 claimers | p50 88 ms, 173 ms, 384 ms, 736 ms; p99 0.2 s, 0.3 s, 0.9 s, 1.7 s |
| What was busy then | the host, 93 to 94 % (PostgreSQL 1.8 to 2.0 CPUs, RPA Control 0.9 to 1.0); all 10 pool connections in 8 to 23 % of samples |
| 10, 100, 400 claims waiting on an empty queue, one item added every 500 ms | 20, 202, 794 claim tries an item; from the add to its claim p50 15 ms, 13 ms, 491 ms; host 13 %, 31 %, 91 % busy |
| Items of 1 KiB: added; claimed and completed with a result as large, 10 claimers | 2,646 items/s; 460 items/s |
| Items of 64 KiB: the same | 483 items/s; 199 items/s; leader 161 MiB at most |
| Items of 256 KiB (the largest payload): the same | 139 items/s; 75 items/s; leader 254 MiB at most |
| In the database, per item: 1 KiB; 64 KiB; 256 KiB | 1 KiB for the payload and 2 KiB for the result; 67 KiB and 67 KiB; 267 KiB and 267 KiB |
| 1, 4, 8, 16 claims of 50 items of 256 KiB at once | leader 284, 348, 462, 596 MiB at most (limit 1 GiB) |
| A payload and a result of 262,144 bytes; of one byte more | accepted; `413 too_large`, naming the field |
| 19 queues filled and drained at once (4,000 items and 5 claimers each) | 566 items/s in all, 30 a queue |
| A 20th, quiet queue: from an add to its claim, alone; while the 19 drained | p50 8 ms, p99 12 ms; p50 2.9 s, p99 3.6 s |
| Two queues that feed a thing each; two that feed one thing between them, its limit far above the load (40 claimers, 20 s each) | 597 items/s; 564 items/s |
| Two queues that feed one thing with a limit of 5 runs at once (40 claimers, 22 s) | never more than 5 in progress; 2,501 and 2,500 items taken |
| Deferred to a time: 10,000 items spread over 60 s, beside a drain | handed out 12 s after their time (p50), 17 s at the latest; none before |
| The same, 20,000 items due at one time | handed out 88 s after their time (p50), 125 s at the latest; none before |
| Deferred by their claimer (31 s ahead), 1,000 items | handed out again 6.6 s after their time (p50), 7.8 s at the latest; every attempt given back |
| 2,000 items whose 30 s lock was extended every 10 s for 100 s | 20,000 extends, p50 331 ms, p99 517 ms; no lock lost |
| On disk, payload aside | about 540 bytes an item (indexes included), 770 to 1,200 bytes an audit event |

### What the queue numbers mean for sizing

- **One leader does all the queue work.** Adds, claims and completes run on the replica that leads, against one
  database. A second replica adds availability, not throughput.
- **The replica that does not lead costs n8n a fraction of a second.** Both replicas are endpoints of the Service, so
  about half of n8n's first tries reach the one that does not lead, at any time, and are answered `503 not_leader`.
  The RPA node and the RPA Queue Trigger send each again on a new connection after 250 to 375 ms, and wait by the
  leader backoff only from the thirteenth in a row. The kind end-to-end test runs a few hundred adds, claims and completes
  through the node's own client against two replicas and fails if one of them fails or the adds slow down.
- **Claiming and completing levelled off at about 650 to 700 items a second, from 50 claimers on.** More claimers
  did not add throughput; each waited longer (a claim took 88 ms at the median with 50 claimers, 736 ms with 400).
  On this host the processors were the limit: RPA Control used one (it works on one thread), PostgreSQL two, and the
  pool's 10 connections were all in use only part of the time, so a larger `RPA_QUEUE_DATABASE_POOL_MAX` would not
  have helped here. A database on a host of its own leaves the processors to RPA Control. A run takes seconds to
  minutes and a claim milliseconds: this rate bounds the bookkeeping, far above what the bots themselves work off.
- **Adds of one client key take turns.** RPA Queue reads and works two adds at a time, at most one of each client
  key, so that large adds cannot fill its memory. Eight clients on two keys added 3,026 items a second; clients that
  share one key add one after the other. Give producers that add many items at once keys of their own.
- **A waiting claim costs memory, not a database connection; an add wakes every claim that waits on its queue.** 400
  claims waiting at once added about 17 MiB to the leader and no connection. Each added item is tried for by every
  claim that waits: with 100 waiting an item still reached its claimer in 13 ms, with 400 the host was 91 % busy
  and it took 0.5 s. One client key holds at most 100 waiting claims; the next is
  refused with `429 rate_limited`. Keep the claims that wait on one queue in the low hundreds.
- **Large payloads cost in proportion.** The rate in bytes stays about the same (30 to 35 MiB a second added), so
  items of 256 KiB are added at 139 a second where items of 1 KiB are added at 2,646. An item takes its payload's
  size in the database, and as much again for its result, until retention deletes it: a million items of 64 KiB
  with results as large are about 130 GB. A claim's answer is held in the leader's memory while it is sent: 16
  claims of 50 items of 256 KiB at once took the leader to 596 MiB. Keep payloads to what the bot needs (a
  reference to a document, not the document), and claim large items a few at a time. A claim of the RPA Queue Trigger
  takes up to 50 items, as many as the limit on runs at once and its **Items at Once** leave room for: with the work
  queue patterns' 100, the limit decides, and a lower Items at Once claims fewer.
- **Many queues share the one leader.** 19 queues drained at once at 566 items a second in all, and an item added to
  a quiet 20th queue was claimed after 3 s instead of 8 ms. No queue starved another.
- **A shared limit holds, and costs little.** Two queues that feed one thing with a limit of 5 never had more than 5
  items in progress between them, and each got half (2,501 and 2,500 items). With the limit far above the load, two
  queues that feed one thing took 564 items a second where two that share nothing took 597.
- **A deferred item is handed out after its time, never before, and how long after depends on how many fall due
  together.** The sweeper releases up to 10,000 deferred items every 5 seconds and the claimers then take them in
  their turn: 10,000 items spread over a minute were handed out 12 s after their time, 20,000 due at the same
  second up to 125 s after. Spread the times of a large batch.
- **The sweeper's pace.** Every 5 seconds the leader moves items whose lock ran out to `review`, releases deferred
  items whose time came, and deletes `done` and `failed` items past retention: each in batches of 500, up to 20
  batches or 2 seconds a round, so at most 10,000 items of each every 5 seconds. Moving an item to `review` also
  writes its audit event, so that job reached its 2 seconds first: 3,000 items a round, and 20,000 crashed claims were
  in `review` within 63 s of the claim. Deleting reached its 20 batches: 2,000 items a second. Other claims kept
  their latency while the sweeper ran.
- **A drained backlog leaves dead row versions behind.** Marking a million items done (one statement in the test, many
  completes in real use) left about 1.1 million dead row versions in `items` until autovacuum came by, and a claim
  then took 40 ms at the median instead of 15, up to 307 ms. Autovacuum cleans them on its own schedule; there is
  no RPA Queue setting for it. After a large drain watch the dead tuples of `items`
  (`n_dead_tup` in `pg_stat_user_tables`) and when autovacuum last ran on that table (`last_autovacuum`); a plain
  `VACUUM items` (not `VACUUM FULL`) cleans them without stopping claims.
- **Reading the queue counts for `/metrics` grows with the unfinished items.** With 1,008,000 items waiting the read
  took 541 ms. Each query of that read has a 3 s statement timeout, and the read is done at most once per 5 seconds.
  A read past that timeout leaves the database numbers out of the answer and sets `rpa_queue_database_up` to `0`,
  though the database is up.
- **A restarted database.** Requests made while PostgreSQL restarted were answered `500 internal_error` (18
  completes and 2 claims); RPA Control did not restart and led again 2.7 s after the database's return. The test's
  clients sent those requests again, and every item ended `done` once. The RPA node sends a complete or an extend
  answered with a server error again for up to 15 seconds.
- **A lost leader.** The other replica led 8.7 s after the kill, and no complete was answered for 8.4 s; meanwhile
  requests got `503 not_leader` (81 completes, 30 claims, 3 adds) or a reset connection (18 completes, 2 claims).
  Every item ended `done` once in this run. The items of a claim whose answer is lost with the leader go to
  `review` when their lock runs out (an earlier run had 10 of 30,000). RPA Control's own takeover bound is 10 s
  ([Two replicas](../../images/control/README.md#two-replicas)): a client that gives up on `503 not_leader` sooner
  than that leaves its items to their lock.

### What the queue test does not cover

RPA Control and PostgreSQL on hosts of their own or a managed database; a network between the clients and RPA
Control; the RPA node and n8n themselves (the test's clients send the protocol's requests directly, and send a
request again after `500`, `503` or a reset connection; the kind end-to-end test runs the node's own client against
two replicas); more than a million items in one queue; more than 20
queues; and a leader killed while the sweeper or a large add was writing.

### What to watch

The alert rules and the dashboard in [Monitoring](monitoring.md) read these metrics.

- `rpa_queue_items{queue,status}`: a `new`
  count that grows is work arriving faster than the claimers take it; a `new` or `deferred` count that never falls
  while runs are refused points to a pool with no machine free; a `review` count that grows is work whose lock ran out
  (each is also an audit event `queue.item.review`, an alert).
- In RPA Queue, per thing the queues feed (`feeds`): `rpa_queue_feeds_in_progress` held at `rpa_queue_feeds_limit`
  while `rpa_queue_feeds_demand` stays above it means the limit, or the browser service or pool behind it, is too
  small for the load (the alert `RPAQueueAtLimit`). Demand above 0 with nothing in progress means nothing claims the
  items (the alert `RPAQueueNothingInProgress`). How the limit and the capacity behind it fit together is in
  [Scaling](../guides/scaling.md#work-queues-for-bursts).
- While a pool's machine is off, it depends on whether RPA Queue follows the pool's machines. Without it, the items
  are still handed out, their runs are refused, and the items are deferred: the `new` and `deferred` counts never
  fall. With it, `rpa_queue_feeds_may_run` is 0 for the pool and nothing is handed out: the items wait as `new`,
  untouched, and no attempt and no deferral is spent. `RPAQueueNothingInProgress` stays quiet then.
  `rpa_queue_feeds_read_up` at 0 means RPA Queue cannot follow the pool, and nothing is handed out to it until it can
  (the alert `RPAQueueCannotFollowPool`).
- Which pool is short: `rpa_control_runs_waiting{pool}` and `rpa_control_machines{pool,status}` give the runs waiting
  and the machines of each pool, and the alert `RPAControlRunsWaiting` names the pool. The **Pools** table on the
  console's **Machines** page, `control pools` and `GET /v1/admin/pools` add for each pool its active machines, how
  many are online and free now, and the longest wait. Runs waiting with no machine free, and a longest wait that
  grows, mean the pool needs more machines.
- `rpa_control_machines_connected` against three quarters of `RPA_CONTROL_SERVICE_MAX_CONNECTIONS`, and
  `rpa_control_service_connections` against the whole of it: machines refused with `429 too_many_connections` mean
  the limit is too small for the fleet.
- The leader's memory against its limit.
- `rpa_control_leader` (exactly one replica at `1`) and `rpa_control_database_up`, and the same with `rpa_queue_` for
  RPA Queue.
- In PostgreSQL: the dead tuples of `items` and its last autovacuum, as above, and the size of `items`.
- RPA Queue's log: `the queue sweeper failed` (the job that failed is named) and `queue items went to review`. RPA
  Control's log: `machine did not open its data channel`.

### Run the queue test

Run the workflow `queue-load` from the Actions tab; it also runs once a week and on a push to a branch `load/queue**`.
Started by hand it takes `phases`: empty for the weekly phases, `knee,multi,defer,payload` for the limits.
`images/control/test/load/queue-load.sh` runs it on a host with Docker, Node.js 22 and OpenSSL. `RPA_QLOAD_FILL`,
`RPA_QLOAD_DEEP`, `RPA_QLOAD_DEAD`, `RPA_QLOAD_FAILURE_ITEMS` and `RPA_QLOAD_RETENTION_S` set the sizes,
`RPA_QLOAD_PHASES` which phases run. It prints the tables above and writes them with a JSON file of every number.

## Browser service

How much memory and CPU one replica of the browser service (the `rpa-browser` image) used for each session, how fast
it gave a freed session to a run that waited, what one more connection got when it was full, and what a stop with
sessions open did. These are measurements on one runner with a light test page, not promises: real sites take more
memory and CPU than this page.

### The browser test

The workflow `browser-load` (`.github/workflows/browser-load.yml`, which runs
`images/browser/test/load/browser-load.sh`) on commit `3ea51655` ([run 47500495156](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47500495156)).

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner (4 CPUs, 16 GB of memory). Everything ran on it: one replica
  at a time, built from the checkout, and the clients.
- **Replicas.** Each one hardened like the compose stack, with no swap. The sweep replica took up to 8 sessions
  (`BROWSER_GATE_MAX_SESSIONS=8`) with 8 GiB and 2 CPUs, so that its memory limit could not stop it. The default
  replica had the product's defaults: 4 sessions, a memory limit of 4 GiB (the compose stack's and the chart's) and
  2 CPUs (the chart's request).
- **Sessions.** Through the gate with the engine's own client library and connect options, as the RPA node connects.
  Each session did the same work again and again, with half a second between: open a form page that the test served
  itself, fill five fields, submit, read a table of 50 rows and check it, take a full-page screenshot. That is more
  work without pause than a real run does, on a much lighter page.
- **What it checks.** No replica held more sessions than its limit, by the clients' count and by its own gauge. No
  connection was accepted while a replica drained, and no session open at the stop was cut. The drained replica
  exited with 0. The gate's counters (sessions, and refusals by reason) equal what the clients were answered. A broken
  invariant fails the run. Memory, CPU and times are reported, not judged.

### The browser numbers

| Measure | Measured |
|---|---|
| Replica idle | 122 MiB, no CPU, 17 processes and threads |
| 1, 2, 4, 6, 8 sessions working (sweep replica, 2 CPUs) | memory 318, 545, 966, 1,433, 2,002 MiB; CPU 0.35, 0.73, 1.42, 1.80, 2.01 cores |
| Memory per session above idle | 196 to 235 MiB |
| CPU per session, until the 2 CPUs were used up | 0.35 to 0.37 cores |
| Highest memory, 8 sessions | 2,114 MiB (2,204 MiB by the container's own count) |
| Processes and threads | 74 with 1 session, 485 with 8: about 60 a session |
| One piece of work with 1, 4, 6, 8 sessions working | p50 350, 413, 713, 997 ms |
| Pieces of work a minute, all sessions together, with 4, 6, 8 | 258, 304, 326 |
| Default replica, 4 sessions working | memory 788 MiB, at most 911 MiB of its 4 GiB; CPU 1.43 cores, at most 1.96 |
| After all sessions closed (20 s and 90 s later) | 306 MiB both times, against 122 MiB before the sessions |
| Connect to a usable page, alone; as the last session of a full replica | p50 106 ms, at most 209 ms; p50 199 ms, at most 284 ms |
| One more connection to a full replica | `503` with `X-RPA-Browser: busy` in 1 ms (p50), at most 5 ms |
| A run that waits, when a session closes: from the close to its session; to a usable page | p50 0.47 s, at most 0.89 s; p50 0.56 s, at most 0.97 s |
| 8 clients for 2 free sessions, 20 s | 62 sessions and 122 busy answers; never more than 4 sessions open |
| SIGTERM with 4 sessions working | new connections answered `503` with `X-RPA-Browser: draining` from 33 ms after it, none accepted; `/healthz` with the health token `503 draining`; the 4 sessions went on working, none cut |
| Exit after the drain | 0, 0.35 s after the last session closed |
| A new replica started on the same port | answered `/healthz` (with the health token) 0.7 s after `docker run` |
| The gate's counters against the clients' | equal: 73 sessions; refused 163 busy, 40 draining, 3 each without a token, with a launch option it does not allow, and not a WebSocket upgrade |
| Invariants (no session above the limit, none accepted while draining, none cut, counters that add up) | all held |

### What the browser numbers mean for sizing

- **Set a feed's limit to the largest size the browser may scale to.** The browser scales on its own sessions in use
  plus the runs that wait, over capacity (the chart's KEDA trigger), not on the line of items in RPA Queue. A limit
  equal to today's sessions keeps the line in RPA Queue and the browser does not grow toward its maximum. The limit
  is `autoscaling.max` times `sessionsPerReplica` ([Scaling](../guides/scaling.md#the-browser-service)).
- **Memory: about a quarter of a GiB a session on a light page, plus 0.1 to 0.3 GiB for the replica itself.**
  The replica used 122 MiB with no session, and each session added 200 to 240 MiB. Real sites take more, and how much
  more depends on the site. Keep the default 1 GiB of memory limit a session: 4 sessions used at most 911 MiB of
  their 4 GiB, and the rest is room for heavier pages. Past its limit the container is stopped, and every session in
  it ends. Measure your own sites before you give a session less.
- **CPU: about 0.4 of a CPU a session that works without pause.** On 2 CPUs, 4 sessions used 1.4 CPUs and their work
  took about as long as one session's. With 6 sessions the 2 CPUs were used up: each piece of work took 1.7 times
  as long as with 4, and with 8 sessions 2.4 times as long. Together they did hardly more (304 and 326 pieces of
  work a minute, against 258 with 4). Request half a CPU for each session.
- **Sessions per replica.** 2 CPUs and 4 GiB (the chart's and the ECS module's defaults) fit the default 4 sessions.
  For 8 sessions on one replica give it 4 CPUs and 8 GiB. CPU, not memory, set the limit on this page.
- **Processes.** Each session's browser runs about 60 processes and threads. The compose stack's `pids_limit: 1024`
  fits the default 4 sessions with plenty of room. Raise it with the sessions, at about 60 for each.
- **Memory after the sessions close.** The browsers end with their sessions, but the replica stayed at 306 MiB
  instead of the 122 MiB it started with, 90 s later too. The rest was held by the replica's two Node.js processes,
  most of it by the larger one. Of four runs of the same test, it had fallen back by then in two (to 162 MiB in one of
  them). Leave room for it in the limit.
- **A freed session goes to a waiting run within about a second.** The RPA node asks again about every second when
  the gate answers busy. The waiting run got its session 0.5 s after the close at the median, 0.9 s at the most.
  A full replica answers one more connection at once, so a run that waits costs the replica next to nothing.
- **A stop with sessions open.** On SIGTERM the gate refused every new connection with `503 draining`, `/healthz`
  (asked with the health token) failed at once, and the open sessions went on until they closed. Then the replica exited. Set the drain time to
  your longest run.
- **One replica alone has a gap at a restart.** Between the old replica's exit and the new replica's start, a
  connection gets no answer at all. The RPA node waits only on the gate's busy or draining answer, so a run that starts
  in that gap fails at once. In this test, with the new replica started as soon as the old one was gone, the gap was
  about a second. With more than one replica behind a load balancer, the others can take new runs while one
  restarts (not measured here).

### What the browser test does not cover

Real sites, file downloads and long sessions (memory over hours); the RPA node's own checks on each request; TLS at
the gate; two or more replicas behind a load balancer; and the time Kubernetes takes to add a replica. The measured
replica had 2 CPUs on a shared runner. Other hardware gives other numbers.

### Run the browser test

Run the workflow `browser-load` from the Actions tab; it also runs once a week and on a push to a branch `load/browser**`.
`images/browser/test/load/browser-load.sh` runs it on a host with Docker, Node.js 22 and OpenSSL, after
`pnpm install`. `RPA_BLOAD_STEP_S` sets how long each number of sessions works (30 s), `RPA_BLOAD_IMAGE` a prebuilt
image to measure. It prints the table and writes it with a JSON file of every number.

## n8n in queue mode with bots at a fixed size

What a burst of bot jobs did on n8n in queue mode when the browser service stayed at a fixed size: started directly,
with n8n at a fixed size and with n8n adding workers, and through a work queue of RPA Queue. Measurements on one
runner, not promises. What to do about them is in
[When n8n scales and the browser service or the machines do not](../guides/scaling.md#when-n8n-scales-and-the-browser-service-or-the-machines-do-not).

### The scaling test

The workflow `scaling-load` (`.github/workflows/scaling-load.yml`, which runs `docker/test/load/scaling-load.sh`) on
commit `3b858a32` ([run 47598423350](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47598423350)).

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner (4 CPUs, 16 GB of memory). Everything ran on it.
- **The stack.** The queue-mode compose stack as a person runs it (`docker-compose.yml` with
  `docker-compose.queue.yml`): n8n 2.45.3 with its main process and two workers, Redis, PostgreSQL, the browser
  service, RPA Queue and the sample site. The package was built from the checkout. Each worker ran 5 executions at once.
- **The bots.** The browser service took 4 sessions in all and never more. The bot was approved and signed, and ran on
  the sample site for about 10 seconds (9.8 s alone, in Run Steps). **Wait for a Free Browser Session** was 60
  seconds, to keep the test short. The default is 300.
- **The burst.** 60 webhook calls at once, each one job. Started directly, a call starts a workflow that runs the bot.
  Through the work queue, a call starts a workflow that adds one item, and the pattern `queue-work-items-browser` works
  the queue.
- **n8n adding workers.** n8n itself adds no workers. A scaler in the test stood in for an autoscaler: when executions
  waited in n8n's queue at two reads in a row it started one more worker, at most one every 15 seconds, up to 6.
- **What it checks.** Every job has an outcome, the browser service never held more than 4 sessions, RPA Queue never
  had more items in progress than its limit, and the count of jobs done fits what 4 sessions can run in the time. A
  broken invariant fails the run. A job that failed `busy` is a result, not a failure of the test.

### The scaling numbers

| Scenario | n8n workers | Jobs done | Jobs failed `busy` | n8n's queue, most waiting | Last execution waiting in n8n | n8n executions active, most | Refusals at the full browser service | Items in progress, most | Deferrals | First call to last outcome | Wait for a worker slot, median / longest | Run Steps of the bots that ran, median / longest |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A. Directly, n8n at a fixed size | 2 | 57 | 3 | 50 | 121 s | 10 | 750 | – | – | 148 s | 56.9 / 120.9 s | 19.0 / 57.5 s |
| B. Directly, n8n adds workers | 2 to 6 | 50 | 10 | 50 | 73 s | 30 | 1864 | – | – | 129 s | 32.7 / 72.2 s | 38.1 / 70.0 s |
| C. Work queue, limit 4, n8n at a fixed size | 2 | 60 | 0 | 32 | 3 s | 10 | 0 | 4 | 0 | 150 s | 0 / 2.1 s | 9.6 / 10.4 s |
| D. Work queue, limit 4, n8n adds workers | 2 to 3 | 60 | 0 | 38 | 3 s | 10 | 0 | 4 | 0 | 151 s | 0 / 1.9 s | 9.5 / 10.9 s |
| E. Work queue, limit 10 (above the 4 sessions) | 2 | 60 | 0 | 50 | 3 s | 10 | 777 | 10 | 1 | 182 s | 0 / 2.3 s | 18.4 / 69.6 s |

The browser service held at most 4 sessions in every scenario, and 3.1 to 3.8 on average. Run Steps is
the wait for a free session plus the bot. n8n's queue figures are its own Prometheus metrics
(`n8n_scaling_mode_queue_jobs_waiting` and `_active`), and through the work queue they include the 60 short executions
that add the items.

### What the scaling numbers mean for sizing

- **Started directly, the burst waits inside n8n.** 50 executions waited in n8n's queue, for up to 121 seconds, and
  every running execution held a worker slot while it waited for a session.
- **More workers start more runs for the same sessions.** With 2 workers, 10 runs were in flight for 4 sessions and
  3 of 60 jobs failed `busy`. With 6 workers, 30 were in flight and 10 failed `busy`. The work of a job that
  failed `busy` is kept nowhere.
- **The wait for a session has no order.** A waiting run asks again about once a second, and a freed session goes to
  the run that asks next. A run can wait its whole wait while later runs get through.
- **With a work queue and the limit at the sessions, nothing waits in n8n.** At most 4 items were in progress, the
  browser service refused nothing, and each run took the bot's own time. All 60 jobs were done in 150 seconds, which
  is what 4 sessions need for them.
- **The executions that add the items are a short spike in n8n's queue.** Up to 38 waited, and the last was gone after
  3 seconds. With scaling on, that added one more worker. An autoscaler with a longer look at the queue would add none.
- **A limit above the sessions moves the waiting back to the browser service.** With the limit 10, 10 items were in
  progress for 4 sessions and runs waited up to 60 seconds for a session. 1 of them was refused `busy`:
  the item was deferred and done later, so no work was lost, and the burst took 182 seconds in place of 150.
- **Run to run.** In three runs of this test, 1 to 3 of the 60 jobs failed `busy` with 2 workers and 10 to 12 with 6.
  Through the work queue with the limit 4, none failed and none was deferred in any of them. With the limit 10, 0 to 3
  items were deferred, and the burst took 153 to 229 seconds.
- **When many requests arrive at once, n8n sets how soon each has its answer.** RPA Queue answers an add in
  milliseconds. The answer to the requester comes from n8n's webhook and worker pods, so it depends on whether they
  have CPU to spare. Keep more than one worker running where bursts are expected, or give the workers more CPU. n8n
  pods that have just started answer slowly for their first minutes.

### A pool of Windows machines at a fixed size

The second job of the same workflow (`docker/test/load/scaling-load-pool.sh`) on commit `61ae3267`
([run 47600975952](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47600975952)).

- **The stack.** The same queue-mode stack with RPA Control, and RPA Queue with one queue that feeds the pool with the
  limit 2.
- **The machines.** 2 simulated machines (RPA Control's reference machine, run on the runner), enrolled with a token
  like real ones. They stayed at 2. The bot was 10 approved and signed desktop steps of about a second each, run from
  An Approved Bot through RPA Control (10.5 s alone, in Run Steps).
- **The wait.** **Wait for a Free Machine** was 60 seconds for the runs started directly, to keep the test short (the
  default is 300), and the 30 seconds of the pattern `queue-work-items` through the work queue.
- **Machines off.** In the last two scenarios both machines were off before the burst and came back 60 seconds after
  its first call, once without and once with RPA Queue following the pool's machines.
- **What it checks.** Every job has an outcome, the pool never ran more than 2 bots at once, RPA Queue never had more
  items in progress than its limit, and the jobs counted as done equal the bots the machines ran to the end, by the
  machines' own count. With following on, no item was handed out and no attempt or deferral spent while the machines
  were off.

| Scenario | n8n workers | Jobs done | Jobs failed `busy` | n8n's queue, most waiting | Last execution waiting in n8n | n8n executions active, most | Runs waiting in RPA Control, most / longest wait | Items in progress, most | Deferrals | First call to last outcome | Wait for a worker slot, median / longest | Run Steps of the bots that ran, median / longest |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| P1. Directly, n8n at a fixed size | 2 | 60 | 0 | 50 | 278 s | 10 | 10 / 45 s | – | – | 333 s | 116.8 / 276.9 s | 55.2 / 55.4 s |
| P2. Directly, n8n adds workers | 2 to 6 | 30 | 30 | 50 | 105 s | 30 | 30 / 60 s | – | – | 167 s | 42 / 104.6 s | 66.2 / 68.9 s |
| P3. Work queue, limit 2, n8n at a fixed size | 2 | 60 | 0 | 50 | 4 s | 10 | 2 / 0.7 s | 2 | 0 | 335 s | 0 / 2.9 s | 10.9 / 11.0 s |
| P4. Work queue, limit 2, n8n adds workers | 2 to 3 | 60 | 0 | 42 | 4 s | 10 | 2 / 0.8 s | 2 | 0 | 336 s | 0 / 2.8 s | 11.0 / 11.0 s |
| P5. Work queue, limit 2, machines off for the first 60 s, pool followed | 2 | 60 | 0 | 39 | 5 s | 10 | 0 / – | 2 | 0 | 422 s | 0 / 0 s | 10.2 / 10.6 s |
| P6. Work queue, limit 2, machines off for the first 60 s, pool not followed | 2 | 60 | 0 | 45 | 5 s | 10 | 2 / 29.1 s | 2 | 2 | 390 s | 0 / 3.5 s | 10.9 / 34.8 s |

- **The wait for a machine has an order.** RPA Control keeps one line and gives a free machine to the run that waited
  longest. With 10 runs in flight for 2 machines, each run waited up to 45 seconds inside its worker slot and none
  failed. With 30 in flight the line was longer than the 60 seconds, and 30 of 60 jobs failed `busy`. The browser
  service keeps no line, which is why some of its runs fail at a smaller overload.
- **Started directly, the burst waits inside n8n.** 50 executions waited in n8n's queue, the last for 278 seconds.
- **With a work queue and the limit at the machines, nothing waits.** At most 2 items were in progress, no run waited
  more than a second for a machine, and all 60 jobs were done in 335 seconds, which is what 2 machines need for them.
  The executions that add the items were gone from n8n's queue after 4 seconds, and with scaling on they added
  one more worker.
- **Machines off, pool followed.** Nothing was handed out for the first minute: no execution started, and no attempt
  and no deferral was spent. The first item started within seconds of the machines coming back.
- **Machines off, pool not followed.** Items were handed out to machines that were off. 2 runs waited their 30 seconds
  and were refused, and their items were deferred and done later. The other runs in flight got a machine when it came
  back.
- **Following costs a little time per item.** RPA Queue learns that a machine is free at its next read of the pool, so
  the next item starts a second or two later. After the machines were back, the followed burst took 362 seconds
  where the plain one took 335, about 8% longer with bots of 10 seconds.

### What the scaling test does not cover

Real Windows machines: the pool's machines are simulated, and a simulated machine has no apps to close at the end of a
run, where a real one takes up to about 3 seconds more before its next run starts. n8n's own autoscaler, or one of Kubernetes: the test's scaler
is a stand-in. The default wait of 300 seconds, with which fewer runs fail `busy` and each holds its worker slot for
longer. Hosts of their own for each service, and a network between them: everything ran on one runner.
More than one n8n version, bots of other lengths, and work that keeps arriving in place of one burst. The browser
service adding replicas ([Browser service](#browser-service) and [Scaling](../guides/scaling.md#the-browser-service)).

### Run the scaling test

Run the workflow `scaling-load` from the Actions tab. It also runs on a push to a branch `load/scaling**`.
`docker/test/load/scaling-load.sh` and `scaling-load-pool.sh` run the two halves on a host with Docker, Node.js 22,
curl and OpenSSL. `SCALE_JOBS` sets the
size of the burst and `SCALE_SCENARIOS` which scenarios run. It prints the table and writes it with a JSON file of
every sample.
