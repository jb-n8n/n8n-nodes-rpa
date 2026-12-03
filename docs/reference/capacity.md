# Capacity

For whoever sizes RPA Control: how many machines one RPA Control held under load on stated hardware, what a connected
machine costs in memory, how long a run took to open its channel, and how long the machines took to come back after
the leader was lost. These are numbers of one measured run, an example of what to expect and not a bound.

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
