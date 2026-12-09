# Monitoring

For whoever runs the browser service, RPA Control or RPA Queue: the Prometheus metrics they serve, an alert rule file
and a Grafana dashboard that read them, and what to do first when an alert fires. On Amazon ECS the browser service
also writes CloudWatch metrics: [Amazon ECS](#amazon-ecs).

The two files are in the repository:

- `deploy/monitoring/rpa-alerts.yaml`: the alert rules, in three groups, `rpa-browser`, `rpa-control` and `rpa-queue`.
- `deploy/monitoring/rpa-dashboard.json`: a Grafana dashboard with a row for each service.

They work with any Prometheus that scrapes the services: the Prometheus Operator with the chart's PodMonitor
(`metrics.podMonitor.enabled`) and ServiceMonitors (`control.serviceMonitor.enabled`, `queue.serviceMonitor.enabled`),
a managed Prometheus, or a scrape config of your own. Every alert and every panel sums by `namespace` and `job`, so two
installs in one Prometheus stay apart. The chart's monitors write both labels. A scrape config of your own needs only
`job`.

To turn on the chart's ServiceMonitor for RPA Queue, set these values:

```yaml
networkPolicy:
  enabled: true
queue:
  serviceMonitor:
    enabled: true
    labels: { release: kube-prometheus-stack }   # the labels your Prometheus's serviceMonitorSelector selects
  metricsToken:
    existingSecret: rpa-queue-metrics   # key metrics-token, which deploy/scripts/rpa-secrets.sh makes
  networkPolicy:
    admin:
      from:   # your Prometheus pods: NetworkPolicy peers by namespace and pod labels
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: monitoring } }
          podSelector: { matchLabels: { app.kubernetes.io/name: prometheus } }
```

The chart refuses `queue.serviceMonitor.enabled` without `networkPolicy.enabled` and `queue.networkPolicy.admin.from`:
without them the admin listener stays on the pod's loopback, or its NetworkPolicy blocks the scrape. It also refuses it
without `queue.metricsToken.existingSecret`. The chart mounts that token as a file for RPA Queue, and the ServiceMonitor
sends it from the same Secret as `Authorization: Bearer`, so the token is in no manifest. The metrics tokens have
Secrets of their own, `rpa-control-metrics` and `rpa-queue-metrics`, which hold nothing else, and no monitor names any
other Secret of RPA. The monitoring stack needs read access to these two Secrets only, but whether it has more is up to
its own role: the Prometheus Operator of kube-prometheus-stack may read every Secret of the cluster
([What the Prometheus Operator can read](#what-the-prometheus-operator-can-read)). Prometheus scrapes
every 30 seconds (`queue.serviceMonitor.interval`). RPA Control's ServiceMonitor works the same way, with `control.` in
place of `queue.`.

On the pod's address the admin listener serves HTTPS with the service's certificate (`queue.tls.existingSecret`, and
`control.tls.existingSecret` with `control.tls.mode: pod`). The ServiceMonitor scrapes over HTTPS and checks the
certificate against the first public host. Prometheus trusts its own roots, which fits a certificate from a public CA.
For a certificate from a private CA, put the CA in a ConfigMap in the release's namespace and name it:

```yaml
queue:
  serviceMonitor:
    caConfigMap:
      name: rpa-queue-ca   # kubectl -n rpa create configmap rpa-queue-ca --from-file=ca.crt=./queue-ca.pem
      key: ca.crt          # the default
```

The ServiceMonitor never names the Secret that holds the private key, so the monitoring stack needs no access to it.
With `control.tls.mode: proxy` RPA Control's ServiceMonitor scrapes plain HTTP.

With the [`k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md) Terraform module, the same values are
inputs. `network_policy_enabled` is on by default, and `queue` and `control` each take the other two.
`service_monitor.ca_config_map` (`name`, and `key`, `ca.crt` by default) is the chart's `serviceMonitor.caConfigMap`:

```hcl
  queue = {
    # ... as before
    service_monitor = { enabled = true, labels = { release = "kube-prometheus-stack" }, ca_config_map = { name = "rpa-ca" } }
    metrics_token   = { secret_name = "rpa-queue-metrics" }
    admin_from = [{
      namespace_selector = { "kubernetes.io/metadata.name" = "monitoring" }
      pod_selector       = { "app.kubernetes.io/name" = "prometheus" }
    }]
  }
```

The examples [`eks-managed-terraform-aws-n8n`](../../deploy/terraform/examples/eks-managed-terraform-aws-n8n/README.md)
and [`aks-managed-terraform-azurerm-n8n`](../../deploy/terraform/examples/aks-managed-terraform-azurerm-n8n/README.md)
set them for both services, with the browser's PodMonitor, and install a Prometheus that scrapes all three. Their three
monitors scrape over HTTPS and trust the CA in the ConfigMap `rpa-ca`, which you make from the public certificate of
the CA that issued `rpa-control-tls`, `rpa-queue-tls` and `rpa-browser-tls`.

## What the Prometheus Operator can read

The monitors name the three metrics tokens' Secrets and the CA's ConfigMap, nothing else. The Prometheus Operator
reads those and writes the tokens into Prometheus's configuration. Prometheus's own role grants no access to Secrets.

What the operator may read is set by its own role, not by RPA. kube-prometheus-stack (94.5.0, the version the two
examples install) binds the operator to a ClusterRole with `get`, `list`, `watch`, `create`, `update` and `delete` on
Secrets and ConfigMaps in every namespace. So the operator, and anything that runs with its service account, can read
every Secret of the cluster, RPA's included: the browser's token, the admin keys and audit signing keys of RPA Control
and RPA Queue, and their database addresses. The chart has no setting that narrows this role.
`prometheusOperator.namespaces` narrows what the operator watches, not what the role allows, and RPA's other Secrets
are in the same namespace as the metrics tokens, so a role limited to that namespace would still reach them.

What to do about it:

- Treat the namespace `monitoring`, the operator's pod and its service account as able to read RPA's Secrets. Give
  only the people who may read those Secrets the right to change or exec into anything there.
- For a role of your choosing, run a Prometheus Operator of your own, or a Prometheus with a scrape config of your
  own that reads the metrics tokens from files ([Amazon ECS](#amazon-ecs) shows one). In the two examples, delete the
  resource `helm_release.prometheus` and point the three locals below it at yours.

## The metrics

The services serve counts with fixed names. The browser service's metrics are session counts and refusals only, never
a header, a path or a token: nothing a client sent. RPA Control's and RPA Queue's are counts and fixed names, never a
machine name, a key's name, a token, a hash or a payload. The labels that hold a name you chose are `pool`, the pool's
name, on RPA Control's `rpa_control_runs_waiting` and `rpa_control_machines`, `queue`, the work queue's name, and RPA
Queue's `feeds`, which names a Windows pool as `pool:<name>`. Nothing else in RPA Control's metrics names a pool, a
machine or a key. The metrics need no other label.

RPA Control's runs waiting and machines are shown by pool in the metrics. The console's Machines page and `control pools`
add each pool's machines online and free and its longest wait.

### Browser service

`GET /metrics` on port 9464 of each replica (`BROWSER_GATE_METRICS_PORT`), with
`Authorization: Bearer <metrics token>`. A call without it gets `401`, and any other path `404`. The gate opens the port only when
`BROWSER_GATE_METRICS_TOKEN_FILE` names a file with the metrics token: one or two lines, each `rpa_mt_` and at least 43
base64url characters. Two lines let you change the token without a gap. Without the file there is no metrics port.
With TLS on the gate, the port serves HTTPS with the gate's certificate. Without it, plain HTTP. It listens on the
address `BROWSER_GATE_HOST` names, unless `BROWSER_GATE_METRICS_HOST` names another. The chart's NetworkPolicy admits
only `metrics.from` to 9464 and its Service never carries the port. On ECS the port stays closed: the gate reports
through EMF lines in its log stream.

In the chart, `metrics.token.existingSecret` names the Secret with the metrics token (key `metrics-token`, or
`metrics.token.key`). The pods read it as a file, and the PodMonitor sends it on every scrape. Keep the browser's
metrics token in a Secret of its own, `rpa-browser-metrics`, which `deploy/scripts/rpa-secrets.sh` makes, never in the
gate token's Secret. Your monitoring stack reads the Secret a monitor names, and needs read access to that Secret only.
What it may read beyond that is set by its own role, not by RPA: the Prometheus Operator's role, as kube-prometheus-stack
makes it, may read Secrets in every namespace of the cluster
([What the Prometheus Operator can read](#what-the-prometheus-operator-can-read)). RPA's part is that no monitor names
any other Secret. The chart refuses the gate token's Secret here, and refuses `metrics.podMonitor.enabled` or KEDA
without a metrics token Secret.

With `tls.existingSecret`, the PodMonitor scrapes over HTTPS and checks the certificate for the Service's name in the
cluster (`<release>.<namespace>.svc.cluster.local`). When your own CA issued it, `metrics.podMonitor.caConfigMap`
(`name`, and `key`, by default `ca.crt`) names a ConfigMap with the CA's certificate. The PodMonitor never names the
TLS Secret, so the monitoring stack never reads the gate's private key.

| Metric | What it counts |
|---|---|
| `rpa_browser_sessions_active` | Browser sessions open on this replica |
| `rpa_browser_sessions_capacity` | Sessions this replica takes at most (`BROWSER_GATE_MAX_SESSIONS`, 4 by default) |
| `rpa_browser_draining` | `1` while this replica is shutting down and refuses new sessions, else `0` |
| `rpa_browser_sessions_total` | Counter: sessions accepted since the replica started |
| `rpa_browser_refused_total{reason}` | Counter: connections refused since the replica started, by `reason`: `capacity` (every session in use: a waiting run asks again about once a second, so the refusals per second are about the runs waiting), `draining`, `unauthorized` (a wrong or missing token), `forbidden` (a launch option or request that is not allowed, or no policy hash where one is required), `bad_request` (not a WebSocket upgrade) |

### RPA Control

`GET /metrics` on the admin listener (`RPA_CONTROL_ADMIN_LISTEN`, `127.0.0.1:8081` by default), with
`Authorization: Bearer <metrics token>`. On the loopback it is plain HTTP. On any other address it is HTTPS when RPA
Control has its certificate (`RPA_CONTROL_TLS_CERT_FILE`), checked against the first host of
`RPA_CONTROL_PUBLIC_HOSTS`. The token is a file you make, named by `RPA_CONTROL_METRICS_TOKEN_FILE`: one
line of `rpa_mt_` and 32 random bytes in base64url, or two lines while you change it. Without the setting `/metrics`
answers `401` to every request. The token opens `/metrics` and nothing else. The admin listener stays on the loopback
until you open it. The
chart opens it on the pod's address behind a NetworkPolicy that admits only `control.networkPolicy.admin.from`. The
ECS module opens it only to the security groups in `admin_security_group_ids`. Never admit n8n: n8n runs user code.

Each replica serves its own live numbers, so sum them over the replicas. The database numbers are the same on every
replica, so take the highest, not the sum: a sum reads double with two replicas. When a replica cannot read the
database, it leaves the database numbers out and `rpa_control_database_up` is `0`.

- Sum over the replicas (this replica's own): `rpa_control_leader`, `rpa_control_machines_connected`,
  `rpa_control_channels_open`, `rpa_control_service_connections`, `rpa_control_data_channel_open_timeouts_total`,
  `rpa_control_audit_delivered_total` and `rpa_control_audit_delivery_failures_total`. `rpa_control_database_up` is each
  replica's own read: take the lowest to see whether every replica can read.
- Take the highest (the same on every replica): `rpa_control_machines`, `rpa_control_audit_outbox_pending`,
  `rpa_control_audit_outbox_abandoned` and `rpa_control_audit_outbox_lag_seconds`.
- `rpa_control_runs_waiting` has a number on the replica that leads and `0` on the others, so the sum and the highest
  agree.

| Metric | What it counts |
|---|---|
| `rpa_control_database_up` | `1` when the last read of the database for metrics succeeded |
| `rpa_control_leader` | `1` while this replica leads |
| `rpa_control_machines_connected` | Machines with an authenticated connection to this replica |
| `rpa_control_channels_open` | Data channels open on this replica |
| `rpa_control_runs_waiting{pool}` | Runs waiting for a free machine, by pool: one sample for each pool that has a machine row, `0` when none waits, on the replica that leads (the others show `0`) |
| `rpa_control_service_connections` | Connections open on the service listener of this replica, at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` |
| `rpa_control_data_channel_open_timeouts_total` | Counter: opens a machine did not answer with its data channel within 10 seconds, on this replica since it started |
| `rpa_control_machines{pool,status}` | Enrolled machines by pool and status (`pending`, `active`, `revoked`, `released`). A pool has one spelling here, whatever the letter case of its machines' pool names |
| `rpa_control_audit_outbox_pending` | Audit events waiting for delivery to the audit address (`0` when no audit address is set) |
| `rpa_control_audit_outbox_abandoned` | Audit events given up after 7 days of failed delivery, and kept |
| `rpa_control_audit_outbox_lag_seconds` | Age of the oldest audit event waiting for delivery (`0` when none waits, or when no audit address is set) |
| `rpa_control_audit_delivered_total` | Counter: audit events this replica delivered since it started |
| `rpa_control_audit_delivery_failures_total` | Counter: audit deliveries of this replica that failed since it started |

RPA Control has no work queues, so it reports no work queue items: those are RPA Queue's.

### RPA Queue

RPA Queue, the image that holds the work queues, serves `GET /metrics` on its admin listener
(`RPA_QUEUE_ADMIN_LISTEN`, `127.0.0.1:8081` by default) as RPA Control does, with the same rules: a metrics token
(`RPA_QUEUE_METRICS_TOKEN_FILE`, else `401` to every request), on the loopback until you open it, HTTPS with RPA
Queue's certificate once it is open, and never to n8n. The chart opens it behind a NetworkPolicy that
admits only `queue.networkPolicy.admin.from`. The ECS module `aws-ecs-queue` opens it only to the security groups in
`admin_security_group_ids`.

Sum the live numbers over the replicas and take the highest of the database numbers, as for RPA Control. Sum
`rpa_queue_leader`, `rpa_queue_service_connections`, `rpa_queue_audit_delivered_total` and
`rpa_queue_audit_delivery_failures_total`, which are each replica's own, and take the lowest of `rpa_queue_database_up`.
Take the highest of `rpa_queue_items`, `rpa_queue_oldest_ready_seconds`, the audit outbox gauges and the three
`rpa_queue_feeds_limit`, `rpa_queue_feeds_in_progress` and `rpa_queue_feeds_demand`, which come from the database and
read the same on every replica. While RPA Queue follows a Windows pool's machines, `rpa_queue_feeds_may_run` and
`rpa_queue_feeds_read_up` have a sample on the replica that leads only.

RPA Queue has no machine series: no `rpa_queue_machines_connected`, `rpa_queue_channels_open`,
`rpa_queue_runs_waiting`, `rpa_queue_data_channel_open_timeouts_total` or `rpa_queue_machines`. They are absent, not
`0`.

| Metric | What it counts |
|---|---|
| `rpa_queue_database_up` | `1` when the last read of the database for metrics succeeded |
| `rpa_queue_leader` | `1` while this replica leads |
| `rpa_queue_service_connections` | Connections open on the service listener of this replica, at most `RPA_QUEUE_SERVICE_MAX_CONNECTIONS` |
| `rpa_queue_items{queue,status}` | Work queue items not finished, by queue and status (`new`, `deferred`, `in_progress`, `review`) |
| `rpa_queue_oldest_ready_seconds{queue}` | How long the oldest item that can be handed out now has been able to be handed out, in seconds, by queue. `0` for a queue with none |
| `rpa_queue_feeds_limit{feeds}` | The limit on runs at once of what the queues feed, by `feeds`: `browser` (the browser service) or `pool:<name>` (a Windows pool) |
| `rpa_queue_feeds_in_progress{feeds}` | Items in progress across the queues that feed it |
| `rpa_queue_feeds_demand{feeds}` | Items in progress plus items ready now, across the queues that feed it (deferred items and items in review are left out) |
| `rpa_queue_feeds_may_run{feeds}` | The most runs at once now: the limit, or for a Windows pool whose machines RPA Queue follows, the smaller of the limit and what the machines can take now. On the replica that leads while RPA Queue follows a pool |
| `rpa_queue_feeds_read_up{feeds}` | For a Windows pool RPA Queue follows only: `1` when it has a good answer for the pool from RPA Control of the last 15 seconds, else `0`. On the replica that leads |
| `rpa_queue_audit_outbox_pending` | Audit events waiting for delivery to the audit address (`0` when no audit address is set) |
| `rpa_queue_audit_outbox_abandoned` | Audit events given up after 7 days of failed delivery, and kept |
| `rpa_queue_audit_outbox_lag_seconds` | Age of the oldest audit event waiting for delivery (`0` when none waits, or when no audit address is set) |
| `rpa_queue_audit_delivered_total` | Counter: audit events this replica delivered since it started |
| `rpa_queue_audit_delivery_failures_total` | Counter: audit deliveries of this replica that failed since it started |

The three `feeds` series are per thing the queues feed: `rpa_queue_feeds_limit`, the limit on runs at once a person
set; `rpa_queue_feeds_in_progress`; and `rpa_queue_feeds_demand`. RPA Queue hands out an item only while fewer items
are in progress than the limit, so work beyond the limit waits in RPA Queue, not on an n8n worker. Demand over the
limit for a while means work waits for runs at once. A person raises the limit with `control feeds set` once the
browser service or the pool can take more ([Scaling](../guides/scaling.md)). After a lower limit, in progress can stay
above it for a while: the runs in progress end, and nothing more is handed out until fewer are in progress.

Two more `feeds` series tell about a Windows pool whose machines RPA Queue follows (`RPA_QUEUE_CONTROL_URL`,
[RPA Queue and RPA Control](../../images/control/README.md)). `rpa_queue_feeds_may_run` at 0 while the pool's limit is
above 0 means no machine of the pool can take a run now, and its items wait untouched. `rpa_queue_feeds_read_up` at 0
means RPA Queue cannot follow the pool, and nothing is handed out to it until it can: `feeds list` says why. Only the
replica that leads has these two series, so read them with `max by (namespace, job, feeds)`.

`rpa_queue_oldest_ready_seconds` is the age of the line in each queue. It counts from when the item could first be
handed out: when it was added, or for a deferred item the time it was deferred to, or when it became `new` again after
a failure with attempts left or a person's **Run it again**. A deferred item counts only once its time has come, and
items in progress, in review or finished do not count. Every queue has a sample, `0` when nothing in it can be handed
out. Each replica reads the same number from the database, so read it with `max by (namespace, job, queue)`.
`control items <queue>` shows the items behind it ([See the line](operator.md#see-the-line)).

No alert watches `rpa_queue_feeds_may_run` at 0 while items are ready. It looks the same for a machine that is off for
the night or the weekend on purpose as for one that broke, and for a pool whose machines are busy with runs that did
not come from its queues. No wait tells these apart. RPA: Operations mails a machine that is offline for over 5
minutes ([What RPA: Operations covers instead](#what-rpa-operations-covers-instead)).

## Load the files

### The alert rules

The file has three groups, one for each service: `rpa-browser`, `rpa-control` and `rpa-queue`. Load only the groups of the services you run, and delete the others from your copy. Each group has an alert that
fires when its service reports no metrics at all: [RPABrowserNoCapacity](#rpabrowsernocapacity),
[RPAControlNotOneLeader](#rpacontrolnotoneleader) and [RPAQueueNotOneLeader](#rpaqueuenotoneleader).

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

The PrometheusRule exists at once. Prometheus lists its groups only a few minutes later, because the operator writes
them into Prometheus's configuration and Prometheus then reloads it. A check right after the apply shows no
`rpa-browser`, `rpa-control` or `rpa-queue` group, and that is not a failed install. Check with
`kubectl -n rpa-browser get prometheusrule rpa-alerts`, then look at the rules page in Prometheus (or
`GET /api/v1/rules`) a few minutes on.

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
and the audit events waiting, abandoned and their lag.
The row **RPA Queue** shows the leader and the database, the limit, in progress and demand of each thing the queues
feed on one panel, work queue items by queue and status, the audit events waiting, abandoned and their lag, and what
each thing fed may run now against its limit.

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
| [RPAQueueNotOneLeader](#rpaqueuenotoneleader) | page | 1 minute | Not exactly one replica leads, or none reports |
| [RPAQueueDatabaseDown](#rpaqueuedatabasedown) | page | 2 minutes | A replica cannot read its database |
| [RPAQueueNothingInProgress](#rpaqueuenothinginprogress) | ticket | 10 minutes | Items are ready for one thing the queues feed, it may run them, and none is in progress |
| [RPAQueueAtLimit](#rpaqueueatlimit) | ticket | 30 minutes | One thing the queues feed is at its limit on runs at once, and more items are ready |
| [RPAQueueCannotFollowPool](#rpaqueuecannotfollowpool) | ticket | 10 minutes | RPA Queue cannot follow the machines of a Windows pool, and items for it are ready |
| [RPAQueueItemWaitingLong](#rpaqueueitemwaitinglong) | ticket | 5 minutes | The oldest item of a queue that can be handed out has waited more than an hour |
| [RPAQueueAuditLag](#rpaqueueauditlag) | ticket | 5 minutes | The oldest audit event waiting for delivery is more than an hour old |
| [RPAQueueAuditAbandoned](#rpaqueueauditabandoned) | ticket | at once | The count of abandoned audit events went up in the last day |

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
reaches their port 9464 (`metrics.from` in the chart) with the metrics token (`metrics.token`): the dashboard's **Replicas serving and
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

The alert has one `pool` label for each pool that waits. Look at that pool in the **Pools** table on the console's
**Machines** page, or with `control pools`. It shows the pool's machines online and free and its runs waiting. Add
machines to that pool, or spread the runs over the day.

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

### RPAQueueNotOneLeader

For 1 minute no RPA Queue replica led, two did, or no replica reported metrics. A takeover takes 10 seconds at most.
Without a leader, RPA Queue answers adds, claims and completes `503 not_leader`, so no item is handed out.

First read the replicas' logs for `leading` and `stopped leading` and its reason. A replica that cannot reach the
database stops leading. When no replica reports, check that the pods or tasks run and that Prometheus reaches the admin
listener.

### RPAQueueDatabaseDown

For 2 minutes at least one RPA Queue replica could not read its database for metrics. PostgreSQL is down or out of
reach, or the read took longer than its 3 second timeout, as with a very large backlog of unfinished work queue items.
The database numbers are missing from the dashboard meanwhile.

First check PostgreSQL, its connections and the network path from RPA Queue, then RPA Queue's log.

### RPAQueueNothingInProgress

For 10 minutes the queues that feed one thing, the browser service or a Windows pool (the alert's `feeds` label), had
items ready, room to run them and none in progress. Nothing claimed them, so the work waits.

First check, in this order:

1. The workflow that takes these items, with the RPA Queue Trigger or Get Next Queue Item, is published and active.
2. n8n runs, and the workflow's RPA Queue credential reaches RPA Queue: a wrong key or an instance policy that refuses
   RPA Queue's address stops every claim.

A Windows pool with no machine online does not show here. When RPA Queue follows the pool's machines, the pool may run
nothing (`rpa_queue_feeds_may_run` at 0), so nothing claims its items on purpose. The alert stays quiet while the pool
could run nothing for the whole last 10 minutes. When RPA Queue does not follow the pool, its items are still handed
out, find no machine and are deferred. RPA: Operations mails each machine that is offline for over 5 minutes, and an
item deferred 30 times goes to a person
([A run refused for lack of capacity](../guides/long-work.md#a-run-refused-for-lack-of-capacity)).

### RPAQueueAtLimit

For 30 minutes the items in progress for one thing the queues feed (the alert's `feeds` label) were at its limit on
runs at once, and more items were ready. Work arrives faster than the runs at once allow, so it waits in RPA Queue. The
limit, or the browser service or pool behind it, is too small for the load.

First compare the limit (`control feeds list`) with what the browser service or the pool runs at once at its largest:
for the browser service its most replicas times the sessions of each, for a pool its machines. If the limit is
smaller, raise it with `control feeds set`. If it is already that large, add capacity first, then raise the limit, or
spread the work over the day ([Scaling](../guides/scaling.md)).

### RPAQueueCannotFollowPool

For 10 minutes RPA Queue had no good read from RPA Control of what the machines of one Windows pool (the alert's
`feeds` label) can take, and items for that pool were ready. RPA Queue hands out nothing to that pool until it can.
The items wait untouched: no attempt and no deferral is spent. Nothing fails, so this is a ticket, not a page.

The alert reads `rpa_queue_feeds_read_up`. Only the replica that leads has it, and only for a pool RPA Queue follows.
A restart or a change of leader leaves a gap of a few seconds, and a new leader shows 0 until its first answer. So the
alert fires only when no read of the last 5 minutes was good, and that has held for 5 minutes more. A takeover in RPA
Control takes 10 seconds at most. When RPA Control itself is down,
[RPAControlNotOneLeader](#rpacontrolnotoneleader) fires too.

First run `control feeds list` in RPA Queue. Its line for the pool says why: RPA Control cannot be reached or did not
answer in time, it refused the key, the key is not a read-only key, its answer has no such pool (the key does not name
it, or no machine is enrolled in it), or its answer cannot be read. RPA Queue takes a read-only key only: with any
other key it hands out nothing to the pool and says why. RPA Queue logs one line when the pool's state changes, with a
code such as `ETIMEDOUT`, `HTTP 401` or `key_not_read_only`. Then fix the network path to RPA Control's service
listener, or make a new read-only key that names the pool ([Follow the machines of a Windows pool](../install/rpa-queue.md#8-follow-the-machines-of-a-windows-pool),
[on Kubernetes](../install/rpa-queue-kubernetes.md#follow-the-machines-of-a-windows-pool),
[on Amazon ECS](../install/rpa-queue-ecs.md#follow-a-windows-pools-machines)).

### RPAQueueItemWaitingLong

For 5 minutes the oldest item of one work queue (the alert's `queue` label) that could be handed out had waited more
than an hour. Nothing took it. The shipped rule says one hour: change the `3600` in its expression to the longest wait
your work allows.

First run `control items <queue>` in RPA Queue to see the line ([See the line](operator.md#see-the-line)). Then:

1. The workflow that takes the queue's items, with the RPA Queue Trigger or Get Next Queue Item, is published and
   active. [RPAQueueNothingInProgress](#rpaqueuenothinginprogress) fires too when nothing at all is in progress.
2. `control feeds list`: what the queue feeds may be at its limit on runs at once, with other queues' items ahead
   ([RPAQueueAtLimit](#rpaqueueatlimit)).
3. Work may come faster than it runs for a while. The line then shortens once the burst is over.

An item that must not run any more can be cancelled while it waits: `control item cancel <id>`
([Cancel a waiting item](operator.md#cancel-a-waiting-item)).

### RPAQueueAuditLag

The oldest audit event of RPA Queue that waits for delivery to the audit address is more than an hour old. As for
[RPAControlAuditLag](#rpacontrolauditlag), events are given up after 7 days of failed delivery, and without an audit
address the alert stays quiet.

First run `control audit` in RPA Queue: it shows the last delivery and the last delivery error. Then check the audit
receiver and the way to it ([Delivery](audit-events.md#delivery)).

### RPAQueueAuditAbandoned

In the last day the count of RPA Queue's abandoned audit events went up. They stay in RPA Queue's outbox for good but
are not sent again, so the audit receiver's copy has a gap. It clears a day after the last rise.

First fix delivery as for [RPAQueueAuditLag](#rpaqueueauditlag). Then read the abandoned events from RPA Queue's outbox
with SQL (their `abandoned_at` is set) and give them to whoever keeps the audit record.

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

RPA Control on ECS serves the same `/metrics`. Give the module `metrics_token_secret_arn`, a Secrets Manager secret
of its own that holds the metrics token alone. Only the scraper's role may read it. The task reads it as a file. A Prometheus in a security group that
`admin_security_group_ids` admits can then scrape it with the same token in a file of its own, and load the group
`rpa-control`. With TLS in the task (`load_balancer.type = "network"`, the default) the admin listener serves HTTPS
with the task's certificate. Prometheus trusts the CA that issued it, or the certificate itself, and checks the first
of `public_hosts`, since it scrapes the task's address:

```yaml
scrape_configs:
  - job_name: rpa-control
    scheme: https
    tls_config:
      ca_file: /etc/prometheus/rpa-control-ca.pem   # the CA of the task's certificate, or the certificate
      server_name: rpa.example.com                  # the first of public_hosts
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/rpa-control-metrics-token   # the token, one line
    static_configs:
      - targets: ["<task address>:8081"]
```

With TLS at an application load balancer the admin listener serves plain HTTP inside the VPC: leave out `scheme` and
`tls_config`.

RPA Queue on ECS (the module `aws-ecs-queue`) does the same with its own `metrics_token_secret_arn`,
`admin_security_group_ids` and the group `rpa-queue`, always over HTTPS with the task's certificate.
