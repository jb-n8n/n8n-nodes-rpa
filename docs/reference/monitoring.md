# Monitoring

For whoever runs the browser service or RPA Control: the Prometheus metrics both serve, an alert rule file and a
Grafana dashboard that read them, and what to do first when an alert fires. On Amazon ECS the browser service also
writes CloudWatch metrics: [Amazon ECS](#amazon-ecs).

The two files are in the repository:

- `deploy/monitoring/rpa-alerts.yaml`: the alert rules, in two groups, `rpa-browser` and `rpa-control`.
- `deploy/monitoring/rpa-dashboard.json`: a Grafana dashboard with a row for each service.

They work with any Prometheus that scrapes the two services: the Prometheus Operator with the chart's PodMonitor
(`metrics.podMonitor.enabled`) and ServiceMonitor (`control.serviceMonitor.enabled`), a managed Prometheus, or a scrape
config of your own. Every alert and every panel sums by `namespace` and `job`, so two installs in one Prometheus stay
apart. The chart's monitors write both labels. A scrape config of your own needs only `job`.

## The metrics

Both services serve counts with fixed names. The browser service's metrics are session counts and refusals only, never
a header, a path or a token: nothing a client sent. RPA Control's are counts and fixed names, never a machine name, a
pool, a key's name, a token, a hash or a payload. The one label that holds a name you chose is `queue`, the work queue's
name. The metrics need no other label, and the files here read none.

Numbers per pool are not metrics: the console's Machines page and `control pools` show each pool.

### Browser service

`GET /metrics` on port 9464 of each replica (`BROWSER_GATE_METRICS_PORT`, `0` turns it off), plain HTTP without a
token. Whoever reaches the port may read it. With TLS on, the gate serves it on `127.0.0.1` only; otherwise on the
address `BROWSER_GATE_HOST` names, unless `BROWSER_GATE_METRICS_HOST` names another. The chart's NetworkPolicy admits
only `metrics.from` to 9464 and its Service never carries the port. The ECS module admits only `metrics_cidrs`, empty by
default.

| Metric | What it counts |
|---|---|
| `rpa_browser_sessions_active` | Browser sessions open on this replica |
| `rpa_browser_sessions_capacity` | Sessions this replica takes at most (`BROWSER_GATE_MAX_SESSIONS`, 4 by default) |
| `rpa_browser_draining` | `1` while this replica is shutting down and refuses new sessions, else `0` |
| `rpa_browser_sessions_total` | Counter: sessions accepted since the replica started |
| `rpa_browser_refused_total{reason}` | Counter: connections refused since the replica started, by `reason`: `capacity` (every session in use: a waiting run asks again about once a second, so the refusals per second are about the runs waiting), `draining`, `unauthorized` (a wrong or missing token), `forbidden` (a launch option or request that is not allowed, or no policy hash where one is required), `bad_request` (not a WebSocket upgrade) |

### RPA Control

`GET /metrics` on the admin listener (`RPA_CONTROL_ADMIN_LISTEN`, `127.0.0.1:8081` by default), plain HTTP without
authentication. Whoever reaches the admin listener may read it, so it stays on the loopback until you open it. The
chart opens it on the pod's address behind a NetworkPolicy that admits only `control.networkPolicy.admin.from`. The
ECS module opens it only to the security groups in `admin_security_group_ids`. Never admit n8n: n8n runs user code.

Each replica serves its own live numbers, so sum them over the replicas. The database numbers are the same on every
replica, so take the highest, not the sum. When a replica cannot read the database, it leaves the database numbers out
and `rpa_control_database_up` is `0`.

| Metric | What it counts |
|---|---|
| `rpa_control_database_up` | `1` when the last read of the database for metrics succeeded |
| `rpa_control_leader` | `1` while this replica leads |
| `rpa_control_machines_connected` | Machines with an authenticated connection to this replica |
| `rpa_control_channels_open` | Data channels open on this replica |
| `rpa_control_runs_waiting` | Runs waiting for a free machine on this replica |
| `rpa_control_service_connections` | Connections open on the service listener of this replica, at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` |
| `rpa_control_data_channel_open_timeouts_total` | Counter: opens a machine did not answer with its data channel within 10 seconds, on this replica since it started |
| `rpa_control_machines{status}` | Enrolled machines by status (`pending`, `active`, `revoked`, `released`) |
| `rpa_control_queue_items{queue,status}` | Work queue items not finished, by queue and status (`new`, `deferred`, `in_progress`, `review`) |
| `rpa_control_audit_outbox_pending` | Audit events waiting for delivery to the audit address (`0` when no audit address is set) |
| `rpa_control_audit_outbox_abandoned` | Audit events given up after 7 days of failed delivery, and kept |
| `rpa_control_audit_outbox_lag_seconds` | Age of the oldest audit event waiting for delivery (`0` when none waits, or when no audit address is set) |
| `rpa_control_audit_delivered_total` | Counter: audit events this replica delivered since it started |
| `rpa_control_audit_delivery_failures_total` | Counter: audit deliveries of this replica that failed since it started |

RPA Queue, the image that holds the work queues, reports the same series with the prefix `rpa_queue_` in place of
`rpa_control_`, and the queue items as `rpa_queue_items{queue,status}`: `rpa_queue_database_up`, `rpa_queue_leader`,
`rpa_queue_audit_outbox_pending` and so on. It has no machine series, no `rpa_queue_machines_connected`, channels open,
runs waiting, data channel open timeouts or machines: they are absent, not `0`. The alert rules and the dashboard
below name the `rpa_control_` series, so they watch RPA Control only; for RPA Queue, copy the `rpa-control` group with
the names changed, and leave out the machine alerts. RPA Control still reports `rpa_control_queue_items` for the
queues made before.

RPA Queue also reports three series per thing its queues feed, the browser service or a Windows pool, with the label
`feeds` (`browser` or `pool:<name>`): `rpa_queue_feeds_limit`, the limit on runs at once a person set;
`rpa_queue_feeds_in_progress`, the items in progress across the queues that feed it; and `rpa_queue_feeds_demand`,
those plus the items ready now (deferred items and items in review are left out). Demand over the limit for a while
means work waits for runs at once; a scaler sizes the browser service or a pool on demand, up to what it may run, and
a person raises the limit with `control feeds set` once the browser service or the pool can take more. After a lower
limit, in progress can stay above it for a while: the runs in progress end, and nothing more is handed out until fewer
are in progress.

## Load the files

### The alert rules

Load only the group of each service you run, and delete the other group from your copy. Each group has an alert that
fires when its service reports no metrics at all: [RPABrowserNoCapacity](#rpabrowsernocapacity) and
[RPAControlNotOneLeader](#rpacontrolnotoneleader).

With a Prometheus of your own, copy the file next to its configuration and name it under `rule_files`:

```yaml
rule_files:
  - rpa-alerts.yaml
```

With the Prometheus Operator, the file is the `spec` of a PrometheusRule. Save these six lines as `rpa-alerts-rule.yaml`:

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: rpa-alerts
  labels: { release: kube-prometheus-stack }   # the labels your Prometheus's ruleSelector selects
spec:
```

Then add the file below them, indented by two spaces, and apply it:

```sh
sed 's/^/  /' deploy/monitoring/rpa-alerts.yaml >> rpa-alerts-rule.yaml
kubectl -n rpa-browser apply -f rpa-alerts-rule.yaml
```

Each alert has the label `severity`: `page` (runs fail now) or `ticket` (runs wait or something needs a look). Route
them in Alertmanager by that label.

### The dashboard

In Grafana (11 or later), **Dashboards → New → Import**, upload `deploy/monitoring/rpa-dashboard.json` and import it.
It uses Grafana's built-in panels only. Pick the Prometheus at the top (**Data source**) and the namespaces
(**Namespace**). **All** also shows series without a `namespace` label, as a scrape config of your own writes them.

With the Grafana of kube-prometheus-stack, its sidecar loads a ConfigMap that has the label `grafana_dashboard`:

```sh
kubectl -n monitoring create configmap rpa-dashboard --from-file=deploy/monitoring/rpa-dashboard.json
kubectl -n monitoring label configmap rpa-dashboard grafana_dashboard=1
```

The row **Browser service** shows sessions in use against capacity, runs waiting, the demand the autoscaler holds (the
chart's KEDA query for each install), replicas serving and draining, and refusals by reason. The row **RPA Control**
shows the leader and the database, machines connected and by status, runs waiting for a machine, data channels open,
work queue items by queue and status, and the audit events waiting, abandoned and their lag.

## Alerts

| Alert | Severity | Fires after | When |
|---|---|---|---|
| [RPABrowserRunsWaiting](#rpabrowserrunswaiting) | ticket | 10 minutes | Runs wait for a free browser session |
| [RPABrowserNoCapacity](#rpabrowsernocapacity) | page | 2 minutes | Every replica is draining, or none reports |
| [RPABrowserTokenRefused](#rpabrowsertokenrefused) | ticket | 10 minutes | Connections are refused for a wrong or missing token |
| [RPAControlNotOneLeader](#rpacontrolnotoneleader) | page | 1 minute | Not exactly one replica leads, or none reports |
| [RPAControlDatabaseDown](#rpacontroldatabasedown) | page | 2 minutes | A replica cannot read its database |
| [RPAControlRunsWaiting](#rpacontrolrunswaiting) | ticket | 10 minutes | Runs wait for a free machine |
| [RPAControlAuditLag](#rpacontrolauditlag) | ticket | 5 minutes | The oldest audit event waiting for delivery is more than an hour old |
| [RPAControlAuditAbandoned](#rpacontrolauditabandoned) | ticket | at once | The count of abandoned audit events went up in the last day |
| [RPAControlDataChannelNotOpened](#rpacontroldatachannelnotopened) | ticket | at once | Machines did not open their data channel three times or more in 15 minutes |

### RPABrowserRunsWaiting

The browser service refused runs as busy for 10 minutes. A run that finds every session in use waits up to its
**Wait for a Free Browser Session** and asks again about once a second. With scaling working, the wait ends within a
few minutes, once a new replica serves. So 10 minutes of waiting means the service is at its maximum number of
replicas, or its autoscaler does not see the demand.

First compare the replica count with the maximum: `autoscaling.max` in the chart, `max_tasks` in the ECS module. On
Kubernetes, `kubectl describe scaledobject` shows whether KEDA reads its query. In the `hpa-cpu` mode the service
scales on CPU, not on runs waiting: [Drain, evictions and scaling](../deploy/kubernetes.md#10-drain-evictions-and-scaling).
Then raise the maximum, or make room for more replicas.

### RPABrowserNoCapacity

For 2 minutes every replica was draining, or no replica reported metrics. Runs get no session and fail `busy` once
their wait ends. With two browser services in one Prometheus, the "no metrics" part fires only when neither reports.

First check that the pods or tasks run and are ready, and that no rollout is stuck. If they run, check that Prometheus
reaches their port 9464 (`metrics.from` in the chart, `metrics_cidrs` on ECS): the dashboard's **Replicas serving and
draining** is empty then too.

### RPABrowserTokenRefused

For 10 minutes the browser service refused connections with a wrong or missing token. Runs that use such a credential
fail at once. Most often an **RPA Browser** credential in n8n still holds a token from before a rotation.

First find the workflows whose runs fail to connect, and compare the token of their RPA Browser credential with the
service's token. After a rotation, update every credential that reaches the service.

### RPAControlNotOneLeader

For 1 minute no replica led, two did, or no replica reported metrics. A takeover takes 10 seconds at most, so a minute
is not a failover in progress. Without a leader, RPA Control answers machines and runs `503 not_leader`.

First read the replicas' logs for `leading` and `stopped leading` and its reason. A replica that cannot reach the
database stops leading: [Two replicas](../install/rpa-control-kubernetes.md#8-two-replicas). When no replica reports,
check that the pods or tasks run and that Prometheus reaches the admin listener.

### RPAControlDatabaseDown

For 2 minutes at least one replica could not read its database for metrics. PostgreSQL is down or out of reach, or the
read took longer than its 3 second timeout, as with a very large backlog of unfinished work queue items
([Capacity](capacity.md#what-the-queue-numbers-mean-for-sizing)). The database numbers are missing from the dashboard
meanwhile.

First check PostgreSQL, its connections and the network path from RPA Control, then RPA Control's log.

### RPAControlRunsWaiting

For 10 minutes runs waited in RPA Control for a free machine of their pool. Each waits up to its **Wait for a Free
Machine**. Waiting for that long means a pool has too few machines for its work, or its machines are offline or busy
with long runs.

First find the pool that is short: the **Pools** table on the console's **Machines** page, or `control pools`. It
shows each pool's machines online and free and its runs waiting. Add machines to that pool, or spread the runs over
the day.

### RPAControlAuditLag

The oldest audit event that waits for delivery to the audit address is more than an hour old. Delivery keeps trying,
but after 7 days of failed delivery events are given up. Without an audit address nothing waits, and this alert stays
quiet.

First run `control audit`: it shows the last delivery and the last delivery error, a status such as `HTTP 503` or a code
such as `ECONNREFUSED`. Then check the audit receiver and the way to it ([Delivery](audit-events.md#delivery)).

### RPAControlAuditAbandoned

In the last day the count of abandoned audit events went up. Abandoned events stay in RPA Control's outbox for good but
are not sent again, so the audit receiver's copy has a gap in `seq`. The alert watches the count going up, not the
count above 0, which would stay on for good. It clears a day after the last rise.

First fix delivery as for [RPAControlAuditLag](#rpacontrolauditlag). Then read the abandoned events from the outbox with
SQL (their `abandoned_at` is set) and give them to whoever keeps the audit record ([Delivery](audit-events.md#delivery)).

### RPAControlDataChannelNotOpened

In the last 15 minutes a machine did not open the data channel for a run within 10 seconds, three times or more. Each
of those runs went back to wait for a machine. One miss needs no action: the run is given to a machine again. Several
mean a machine or the way to it is broken. RPA Control logs each one as `machine did not open its data channel`, with
the machine's id.

First find those log lines, then check that machine: its runner service and its connection to RPA Control.

## What RPA: Operations covers instead

The workflow [RPA: Operations](templates.md#rpa-operations) mails a machine that is offline for over 5 minutes (but not
one of a pool you list in its **Pools that follow demand**, whose machines are powered off on purpose) and each work
queue item in review. These have no alert here, so one condition is reported once. The audit events marked
`alert: true`, such as `machine.enroll` and `machine.duplicate`, are for your audit receiver to alert on
([Audit events](audit-events.md#events)).

## Amazon ECS

The ECS module's browser service scales on CloudWatch metrics that the gate writes once a minute
(`BROWSER_GATE_EMF=on`): namespace `RPA/Browser`, one dimension `ServiceName = <cluster>/<name>`, and three metrics.

| Metric | What it counts |
|---|---|
| `SessionsActive` | Sessions open on the task when it wrote the line (0 while it drains) |
| `SessionsCapacity` | Sessions the task takes at most (0 while it drains) |
| `CapacityRefusals` | Connections the task refused as busy since its previous line (0 while it drains) |

Every task writes to the same series, so the statistic `Sum` over a minute adds up the tasks. `CapacityRefusals` summed
over a minute and divided by 60 is about the number of runs waiting. An alarm for runs that waited 10 minutes:

```sh
aws cloudwatch put-metric-alarm --alarm-name rpa-browser-runs-waiting \
  --namespace RPA/Browser --metric-name CapacityRefusals \
  --dimensions Name=ServiceName,Value=<cluster>/<name> \
  --statistic Sum --period 60 --evaluation-periods 10 --datapoints-to-alarm 10 \
  --threshold 0 --comparison-operator GreaterThanThreshold \
  --treat-missing-data notBreaching --alarm-actions <SNS topic ARN>
```

RPA Control on ECS serves the same `/metrics`. A Prometheus in a security group that `admin_security_group_ids` admits
can scrape it and load the group `rpa-control`.
