# Capacity

For whoever sizes RPA Control: how many machines one RPA Control held under load on stated hardware, what a connected
machine costs in memory, how long a run took to open its channel, and how long the machines took to come back after
the leader was lost; and, in [Work queues](#work-queues), how fast the work queues took and handed out items and what
a restarted database or a lost leader did to them. These are numbers of measured runs, an example of what to expect
and not a bound.

## What was measured

The workflow `load` (`.github/workflows/load.yml`, which runs `deploy/test/control-load.sh`) on commit `13256ea4`
([run 47146308860](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47146308860)):

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner for public repositories (4 CPUs, 16 GB of memory, runner
  image Ubuntu 26.04). Everything ran on it: RPA Control as two replicas (one leading) behind a round-robin HAProxy,
  PostgreSQL 16.16, and the load itself.
- **Load.** N = 1,000 simulated machines (RPA Control's reference machine, each with its own key, on resumable data
  channels), and M = 100 runs at once through the engine's own worker side (what the RPA node runs in an n8n worker),
  spread over two client keys. First 60 s of steady load (each of the 100 workers running one run of 10 s after
  another), then 100 runs of 2 minutes and a `docker kill` of the leading replica while all 100 were in flight.

## The numbers

| Measure | Measured |
|---|---|
| Machines held by one RPA Control (two replicas, one leading) | 1,000 connected, all counted by the leader |
| Leader's resident memory: none connected, 1,000 connected | 75 MiB, 141 MiB |
| Memory per connected machine | about 68 KiB |
| Leader's peak memory during the runs | 164 MiB (the chart's limit is 512 MiB) |
| Enroll 1,000 machines, 25 at a time | 14.6 s |
| Connect 1,000 machines, each after its random start delay of up to 5 s | half within 3.4 s, all within 27 s |
| Open a run's channel with 100 runs in flight (600 runs) | p50 0.6 s, p95 1.9 s, p99 2.8 s, slowest 4.9 s |
| The same, when the run's first connect reached the leader (324 runs) | p50 0.4 s, p95 1.3 s, p99 1.6 s |
| Leader killed: the other replica led after | 8 s |
| Machines connected again after the kill: 50 %, 99 %, all | 9.5 s, 12.4 s, 12.9 s |
| Runs in flight at the kill that finished with every step done once | 100 of 100 (each resumed its channel) |
| Lease renewals that failed, leaders that fenced themselves | none, none |

The only refusals were `503 not_leader` from the replica that does not lead; no connection was refused for any other
reason, though all 1,000 machines reached RPA Control through the one address of the balancer.

## What the numbers mean for sizing

- **Memory.** A connected machine costs about 68 KiB on the leader; 1,000 machines and 100 runs at once stayed under
  a third of the 512 MiB limit the chart and the compose stack set.
- **Opening a channel.** With two replicas behind a round-robin balancer, a new connection reaches the replica that
  does not lead about half the time, is answered `503 not_leader`, and is sent again 250 ms later on a new
  connection: almost half the runs needed at least one more connect, 1.8 connects per run on average. A run whose
  first connect reached the leader opened within 1.6 s (p99); the slowest of all took 4.9 s, after 7 refusals in a
  row. The extra connects took seconds of Wait for a Free Machine, not minutes.
- **Failover.** With 1,000 machines connected and 100 runs in flight, the machines were back within 13 s of the loss of
  the leader, and each run went on through the new leader without a step done twice. Section 8 of the Kubernetes guide
  has the same with one machine ([Two replicas](../install/rpa-control-kubernetes.md#8-two-replicas)).
- **A run that waits for a free machine holds an n8n worker slot for as long as it waits.** The RPA node waits inside
  its execution, up to Wait for a Free Machine (300 s by default, 3,600 s at most). Size n8n's workers and their
  concurrency for the runs that wait as well as the runs that run.
- **One replica serves at a time, so a second replica adds availability and no capacity.** The replica that does not
  lead answers everything but `/healthz` and `/metrics` with `503 not_leader`. Size the leader for the whole fleet.
- **One client key holds at most 100 data channels and 100 waiting connects at once**; the next is refused with
  `429 rate_limited`. For more runs at once, give the n8n instances more than one RPA Control credential, each with a
  key of its own (the measurement used two keys of 50 runs each).
- **Enrollment tokens** have at most 500 uses: 1,000 machines took two.

## Measure your own

Run the workflow `load` from the Actions tab, or `deploy/test/control-load.sh` on a host with Docker (after
`pnpm install` and `pnpm --filter n8n-rpa-engine build`); `RPA_LOAD_MACHINES` and `RPA_LOAD_RUNS` set N and M. It
prints the table above and writes it with a JSON file of every number. It fails only when a step ran twice, two
replicas led at once, or a machine was not back within 30 s of the kill. Not measured here: real Windows machines on
their own addresses, RPA Control and PostgreSQL on hosts of their own, and more than 1,000 machines.

## Work queues

How fast one RPA Control took and handed out [work queue](../../images/control/README.md#work-queues) items, what a
backlog of a million cost, and what a restarted database and a killed leader did to the items in flight. Measurements
on one runner, not promises: the same test on other hardware, another database host or another network gives other
numbers.

### The queue test

The workflow `queue-load` (`.github/workflows/queue-load.yml`, which runs `images/control/test/load/queue-load.sh`) on
commit `7704d0f3` ([run 47232900427](https://github.com/jb-n8n/n8n-nodes-rpa/actions/runs/47232900427)):

- **Hardware.** One GitHub-hosted `ubuntu-latest` runner (4 CPUs, 16 GB of memory). Everything ran on it: RPA Control
  (one replica, two for the failover), PostgreSQL 17.11 in a container of its own, a round-robin HAProxy in front, and
  the clients. RPA Control's database pool was its default of 10 connections (11 with the lease's own).
- **Clients.** The test's own HTTPS clients with client keys made by `control key create`, through the balancer and
  over TLS, as the RPA node sends them: adds of 100 items, claims of up to 10, a complete for each item.
- **What it checks.** After every phase: no item lost, none handed out twice, none left in progress, the counts of the
  database and of the clients the same. A broken invariant fails the run; the rates and latencies are reported, not
  judged.

### The queue numbers

| Measure | Measured |
|---|---|
| Add 200,000 items in adds of 100, 8 clients at once | 37.6 s, 5,316 items/s; an add of 100: p50 142 ms, p99 240 ms |
| One reference added by 10 clients at once, 100 times | each ended as one item |
| Drain 200,100 items: 50 claimers on 5 client keys, claims of up to 10, a complete for each | 257.5 s, 777 items/s |
| A claim; a complete, during that drain | p50 78 ms, p99 157 ms, slowest 2.1 s; p50 53 ms, p99 91 ms |
| Leader's resident memory during that drain; database connections | 94 MiB at most; 11 |
| 400 claims waiting at once (100 on each of 4 client keys) | leader 93 MiB before, 111 MiB while they waited; database connections 11 before and while |
| The 101st waiting claim of one client key | `429 rate_limited` |
| Waiting claims answered after their items were added | p50 0.7 s, slowest 1.7 s |
| 20,000 items whose claimers died, locked 30 s | all in `review` (20,000 audit events) 61.7 s after the claim, the first 34.5 s after; up to 3,500 a round |
| Other claims before that sweep; during it | p50 7.2 ms, p99 25 ms; p50 7.6 ms, p99 23 ms |
| 200,100 `done` items past retention | 120,000 deleted in 60 s, 10,000 a round; all within about 100 s; items in `review` kept |
| Other claims while those were deleted | p50 5.9 ms, p99 21 ms |
| A claim with 10,000 waiting; with 1,008,000 waiting | p50 13 ms, p99 23 ms; p50 15 ms, p99 40 ms |
| A `/metrics` read with 10,000 unfinished; with 1,008,000 | 139 ms; 500 ms |
| A claim right after 1,010,000 items were marked `done` (1.1 million dead row versions) | p50 37 ms, p99 212 ms, slowest 285 ms (among the first 100) |
| PostgreSQL restarted in a drain of 30,000 (one replica) | database back in 0.7 s, RPA Control leading again 2.6 s later and not restarted; no complete answered for 1.5 s at most; 30,000 `done`, none in `review` |
| The leader killed in a drain of 30,000 (two replicas) | the other led 8.2 s after the kill; no complete answered for 8.3 s at most; 29,990 `done` once, 10 in `review` |
| Invariants (no item lost, none handed out twice, none left in progress, counts that add up) | all held |

### What the queue numbers mean for sizing

- **One leader does all the queue work.** Adds, claims and completes run on the replica that leads, against one
  database. A second replica adds availability, not throughput.
- **A waiting claim costs memory, not a database connection.** 400 claims waiting at once added about 18 MiB to the
  leader and no connection. One client key holds at most 100 waiting claims; the next is refused with
  `429 rate_limited`.
- **The sweeper's pace.** Every 5 seconds the leader moves items whose lock ran out to `review`, releases deferred
  items whose time came, and deletes `done` and `failed` items past retention: each in batches of 500, up to 20
  batches or 2 seconds a round, so at most 10,000 items of each every 5 seconds. Moving an item to `review` also
  writes its audit event, so that job reached its 2 seconds first: 3,500 items a round, and 20,000 crashed claims were
  in `review` within 62 s of the claim. Deleting reached its 20 batches: 2,000 items a second. Other claims kept
  their latency while the sweeper ran.
- **A drained backlog leaves dead row versions behind.** Marking a million items done (one statement in the test, many
  completes in real use) left about 1.1 million dead row versions in `items` until autovacuum came by, and a claim
  then took 37 ms at the median instead of 13, up to 285 ms. Autovacuum cleans them on its own schedule; there is
  no RPA Control setting for it. After a large drain watch the dead tuples of `items`
  (`n_dead_tup` in `pg_stat_user_tables`) and when autovacuum last ran on that table (`last_autovacuum`); a plain
  `VACUUM items` (not `VACUUM FULL`) cleans them without stopping claims.
- **Reading the queue counts for `/metrics` grows with the unfinished items.** With 1,008,000 items waiting the read
  took 500 ms. Each query of that read has a 3 s statement timeout, and the read is done at most once per 5 seconds.
  A read past that timeout leaves the database numbers out of the answer and sets `rpa_control_database_up` to `0`,
  though the database is up.
- **A restarted database.** Requests made while PostgreSQL restarted were answered `500 internal_error` (24
  completes and 11 claims); RPA Control did not restart and led again 2.6 s after the database's return. The test's
  clients sent those requests again, and every item ended `done` once. The RPA node sends a complete or an extend
  answered with a server error again for up to 15 seconds.
- **A lost leader.** The other replica led 8.2 s after the kill, and no complete was answered for 8.3 s; meanwhile
  requests got `503 not_leader` (77 completes, 40 claims) or a reset connection (16 completes, 4 claims). The items of
  a claim whose answer was lost with the leader went to `review` when their lock ran out: 10 of 30,000. Every other
  item ended `done` once. RPA Control's own takeover bound is 10 s
  ([Two replicas](../../images/control/README.md#two-replicas)): a client that gives up on `503 not_leader` sooner
  than that leaves its items to their lock.

### What the queue test does not cover

RPA Control and PostgreSQL on hosts of their own or a managed database; a network between the clients and RPA
Control; the RPA node and n8n themselves (the test's clients send the protocol's requests directly, and send a
request again after `500`, `503` or a reset connection); payloads of more than a few bytes; more than one queue under
load at once; items that are deferred or extended under load; more than a million items in one queue; and a leader
killed while the sweeper or a large add was writing.

### What to watch

- `rpa_control_queue_items{queue,status}`: a `new` count that grows is work arriving faster than the claimers take
  it; a `review` count that grows is work whose lock ran out (each is also an audit event `queue.item.review`, an
  alert).
- `rpa_control_leader` (exactly one replica at `1`) and `rpa_control_database_up`.
- In PostgreSQL: the dead tuples of `items` and its last autovacuum, as above, and the size of `items`.
- RPA Control's log: `the queue sweeper failed` (the job that failed is named), and `queue items went to review`.

### Run the queue test

Run the workflow `queue-load` from the Actions tab; it also runs once a week and on a push to a branch `load/**`.
`images/control/test/load/queue-load.sh` runs it on a host with Docker, Node.js 22 and OpenSSL. `RPA_QLOAD_FILL`,
`RPA_QLOAD_DEEP`, `RPA_QLOAD_DEAD`, `RPA_QLOAD_FAILURE_ITEMS` and `RPA_QLOAD_RETENTION_S` set the sizes,
`RPA_QLOAD_PHASES` which phases run. It prints the table above and writes it with a JSON file of every number.
