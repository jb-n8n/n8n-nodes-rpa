# RPA Control on Kubernetes and Amazon ECS

RPA Control is the service your Windows machines dial out to; n8n asks it for a free machine and the run goes through
it. [The compose install](rpa-control.md) runs it on one Docker host. This page runs it the way a cluster runs other
services: with the `rpa-browser` Helm chart (or the [`k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md) Terraform module, which installs that chart) on
Kubernetes, and with the `aws-ecs-control` Terraform module on Amazon ECS ([Amazon ECS](#amazon-ecs), at the end).

**One address.** The Windows machines (`-ControlUrl`), RPA Control (the first entry of `control.publicHosts`, which the
chart passes as `RPA_CONTROL_PUBLIC_HOSTS`) and the RPA Control credential in n8n (**RPA Control URL**) use the same
`https://host[:port]`, for example `https://rpa.example.com`. Write the port only when it is not 443. RPA Control binds
the client keys it makes to that address, and there is no `http://` address for the machines or for n8n. On this page,
put your own name in place of `rpa.example.com`, your namespace in place of `rpa` and your release in place of
`rpa-browser`. RPA Control's objects are named after the release: `rpa-browser-control` (the Deployment and the service
listener's Service), `rpa-browser-control-admin` (the admin listener's Service) and `rpa-browser-control-migrate` (the
migration Job).

## 1. What you need

- **The `rpa-browser` chart installed, or ready to install.** RPA Control is a section of the same chart
  ([chart README](../../deploy/helm/rpa-browser/README.md)), off by default: the browser service's values stay as they
  are, and a release that does not turn it on upgrades in place.
- **A CNI that enforces NetworkPolicy.** The chart's policies are what keep everything but the machines away from the
  service listener and everything but your named pods away from the admin listener.
- **A PostgreSQL 13 or later database for RPA Control alone**, reachable from the cluster, for example a managed one.
  The chart does not run a database.
- **A DNS name** for the one address, and a way in for the machines on TCP 443: a `LoadBalancer` Service (TLS in the
  pod) or your ingress controller (TLS at the ingress). See [4. The values](#4-the-values).
- **A certificate for that name**, from a public certificate authority or your own. Every Windows machine and n8n must
  trust it, as on [the compose page](rpa-control.md#1-what-you-need).
- **The image** `ghcr.io/jb-n8n/rpa-control`, released with `rpa-browser` under the same version and tag. Check it as
  the browser image: `gh attestation verify oci://ghcr.io/jb-n8n/rpa-control:<version> --repo jb-n8n/n8n-nodes-rpa`.

## 2. The database

RPA Control uses two database roles. The **owner** runs the migrations and owns the tables; the **runtime** role has
data rights only, so a compromised service cannot change the schema or the triggers that protect its audit records
([Database roles](../../images/control/README.md#database-roles)). Make both roles and the database once, as an
administrator of the database server, with the statements at the top of `images/control/migrations/0001_init.sql`
(for RDS: [the module README](../../deploy/terraform/modules/aws-ecs-control/README.md#database-roles-on-rds) shows how
to do it without a password on a command line or in a log).

Each role connects with a `postgres://` URL, password included. With TLS to the database (do this outside a lab), the
URL checks the server's certificate against your provider's CA certificate, which the chart mounts at
`/etc/rpa-control/database-ca/ca.crt`:

```
postgres://rpa_control_app:<password>@db.example.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/etc/rpa-control/database-ca/ca.crt
postgres://rpa_control_owner:<password>@db.example.com:5432/rpa_control?sslmode=verify-full&sslrootcert=/etc/rpa-control/database-ca/ca.crt
```

Percent-encode any character of a password that is not a letter, a digit, `-`, `.`, `_` or `~`.

## 3. The secrets

The chart never creates a Secret and never takes a secret as a value. Each secret comes from a Secret you make in the
release namespace (by hand, as below, or with External Secrets), and the chart mounts it into the pod as a file:
RPA Control refuses a secret in its environment. Make the files in a folder only you can read, so that no secret is on
a command line or in your shell history, and remove them afterwards:

```sh
mkdir -m 700 ~/rpa-control-secrets && cd ~/rpa-control-secrets
```

**The database URLs.** Write the runtime role's URL into `app.url` and the owner's into `owner.url` with an editor,
one line each, then:

```sh
kubectl -n rpa create secret generic rpa-control-database --from-file=url=app.url
kubectl -n rpa create secret generic rpa-control-database-owner --from-file=url=owner.url
kubectl -n rpa create configmap rpa-control-database-ca --from-file=ca.crt=<your provider's CA bundle>.pem
```

Only the migration Job mounts the owner's URL; the service never sees it.

**The certificate**, with TLS in the pod (the chain, the server's certificate first, and its unencrypted key):

```sh
kubectl -n rpa create secret tls rpa-control-tls --cert=chain.pem --key=key.pem
```

**The admin key** lets the `control` commands make enrollment tokens and client keys. It always has an end, which you
set in `control.adminKey.expires`:

```sh
printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" > admin-key
kubectl -n rpa create secret generic rpa-control-admin --from-file=admin-key=admin-key
```

**The audit key**, when RPA Control delivers its audit events to your SIEM ([Audit delivery](#audit-delivery)): every
delivery is signed with it, and your collector checks the signature with the same key, so give the collector a copy:

```sh
openssl rand -hex 32 > hmac-key
kubectl -n rpa create secret generic rpa-control-audit --from-file=hmac-key=hmac-key
```

Then remove the folder: `rm -f admin-key hmac-key app.url owner.url && cd && rmdir ~/rpa-control-secrets`. The admin
commands run inside the pod, which reads the key from its own file, so you do not need a copy.

## 4. The values

Add a `control` section to the release's values file, beside the browser service's values. Every value is documented
in `deploy/helm/rpa-browser/values.yaml`, and every one this page does not set has a safe default. These are the ones
every install sets:

```yaml
control:
  enabled: true
  image:
    tag: "<version>"
  publicHosts:
    - rpa.example.com
  database:
    urlSecret:
      name: rpa-control-database
    caConfigMap:
      name: rpa-control-database-ca
    migrate:
      urlSecret:
        name: rpa-control-database-owner
  adminKey:
    existingSecret: rpa-control-admin
    expires: "2027-01-31T18:00:00Z"
  networkPolicy:
    database:
      to:
        - ipBlock:
            cidr: 10.0.20.0/24
```

`control.image.tag` is the release, the same as the browser's. The admin key is there for day one (enrollment tokens
and client keys need it); remove it when you are done ([6. Admin commands](#6-admin-commands)).
`control.networkPolicy.database.to` is where the database is, the only place RPA Control may connect to besides DNS.
The chart refuses to render without it, and refuses a range that covers a cloud metadata address. `control.replicas`
is 1 by default; 2 keeps RPA Control up while a replica dies or is upgraded ([8. Two replicas](#8-two-replicas)).

Then pick where TLS ends.

### TLS in the pod

RPA Control serves HTTPS and WSS itself with the certificate of `control.tls.existingSecret`, and the machines reach it
through a TCP load balancer: the Service `rpa-browser-control` as a `LoadBalancer` on 443. The certificate never leaves
the pod, and `externalTrafficPolicy: Local` keeps each machine's own address for RPA Control's per-address limits.

```yaml
control:
  tls:
    mode: pod
    existingSecret: rpa-control-tls
  service:
    type: LoadBalancer
    loadBalancerSourceRanges:
      - 192.0.2.0/24
  networkPolicy:
    service:
      from:
        - ipBlock:
            cidr: 192.0.2.0/24
```

- `control.service.loadBalancerSourceRanges` and `control.networkPolicy.service.from` are the machines' ranges as they
  arrive at the pod. n8n's pods (`n8n.podSelector`) are admitted to the service listener without being listed.
- Cloud load balancers take their options from `control.service.annotations`, for example a TCP (network) load balancer
  that keeps the client's address. A load balancer that ends TLS itself does not fit this mode: use the next one.
- n8n connects to the one address too. If its connection leaves the cluster and comes back through the load balancer,
  it arrives from the cluster's outbound address, not from n8n's pod: add that address to both lists, or make the name
  resolve to the Service inside the cluster (a CoreDNS rewrite of `rpa.example.com` to
  `rpa-browser-control.rpa.svc.cluster.local`). n8n then still checks the certificate against `rpa.example.com`.
- RPA Control reads the certificate at start: after you renew the Secret, run
  `kubectl -n rpa rollout restart deploy/rpa-browser-control`.

### TLS at the ingress

TLS ends at your ingress controller (or another proxy in front), which forwards plain HTTP to the Service
`rpa-browser-control` on port 80. Use this when your certificates already live at the ingress.

```yaml
control:
  tls:
    mode: proxy
  ingress:
    enabled: true
    className: nginx
    annotations:
      nginx.ingress.kubernetes.io/proxy-read-timeout: "300"
      nginx.ingress.kubernetes.io/proxy-send-timeout: "300"
    tlsSecretName: rpa-control-ingress-tls
  networkPolicy:
    service:
      from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
          podSelector:
            matchLabels:
              app.kubernetes.io/name: ingress-nginx
```

- `control.networkPolicy.service.from` must name the proxy and nothing else: the listener is plain HTTP, so it must not
  be reachable any other way. n8n's pods are not admitted here; n8n reaches RPA Control through the ingress, at the one
  address.
- **Trusted proxies.** By default RPA Control trusts no `X-Forwarded-For`, and its per-address limits count the
  ingress controller's own addresses, so the machines behind it share them. `control.trustedProxies`
  (`RPA_CONTROL_TRUSTED_PROXIES`) makes the limits count each machine: RPA Control reads the header from the right and
  takes the first address that is not listed. The trusted ranges must hold only the load balancer or ingress: a range
  with anything else in it, such as the cluster's pod or node range where n8n runs user code, lets that thing choose
  the address it is counted under. List the controller's addresses only if they are fixed, for example a dedicated
  range or node pool.
- The machines and n8n keep long-lived WebSockets open: raise the controller's read and send timeouts above RPA
  Control's 20 s pings, as in the annotations above for ingress-nginx.
- `control.service.type` stays `ClusterIP`, and the chart refuses `control.ingress.enabled` with TLS in the pod.

### Audit delivery

RPA Control records every run, every enrollment and every change an admin makes
([Audit events](../reference/audit-events.md)). Without more values these events stay in its database. To deliver them
to your SIEM, give the collector's `https://` address and the Secret with the key of section 3:

```yaml
control:
  audit:
    url: https://siem.example.com/rpa-audit
    hmacKeySecret:
      name: rpa-control-audit
  networkPolicy:
    audit:
      to:
        - ipBlock:
            cidr: 192.0.2.10/32
```

- The address is HTTPS only, without a query, a user name or a `#fragment`, and the collector's certificate is always
  checked. One that a private CA issued: put that CA's certificate in a ConfigMap
  (`kubectl -n rpa create configmap rpa-control-audit-ca --from-file=ca.crt=<the CA's certificate>.pem`) and set
  `control.audit.caConfigMap.name: rpa-control-audit-ca`.
- `control.networkPolicy.audit.to` is where the collector is (with `networkPolicy.enabled`): the pod may connect there on
  the address's port (443 when it names none), and nowhere else besides DNS and the database. The chart refuses an
  address without `hmacKeySecret.name`, without `networkPolicy.audit.to` while the NetworkPolicy is on, and a range that
  covers a cloud metadata address.
- `kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control audit` shows the backlog and
  the last delivery error.

## 5. Install

```sh
helm upgrade --install rpa-browser deploy/helm/rpa-browser -n rpa -f values.yaml
kubectl -n rpa get pods -l app.kubernetes.io/component=control
```

Before the Deployment, a Job (`rpa-browser-control-migrate`, a Helm hook) applies the schema with the owner role. The
pod shows `Running` and `1/1` once RPA Control has checked the schema as the runtime role and opened its listeners. When
it does not, read why: RPA Control stops at start with one line that names the setting or the file that is wrong.

```sh
kubectl -n rpa logs job/rpa-browser-control-migrate
kubectl -n rpa logs deploy/rpa-browser-control
```

Point the DNS name at the load balancer's address (`kubectl -n rpa get service rpa-browser-control`, or your ingress),
then check it from a machine's network: `https://rpa.example.com/healthz` answers `{"status":"ok"}`.

With Terraform, the `k8s-browser` module takes the same values, except the console's, as its `control` input
([module README](../../deploy/terraform/modules/k8s-browser/README.md#rpa-control)):

```hcl
module "rpa_browser" {
  source = "../../modules/k8s-browser"

  namespace         = "rpa"
  token_secret_name = "rpa-browser-token"
  image             = { repository = "ghcr.io/jb-n8n/rpa-browser", tag = "<version>" }
  n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }

  control = {
    image           = { tag = "<version>" }
    public_hosts    = ["rpa.example.com"]
    tls_mode        = "pod"
    tls_secret_name = "rpa-control-tls"
    database_url    = { secret_name = "rpa-control-database" }
    database_ca     = { config_map_name = "rpa-control-database-ca" }
    migrate_url     = { secret_name = "rpa-control-database-owner" }
    admin_key       = { secret_name = "rpa-control-admin", expires = "2027-01-31T18:00:00Z" }
    service_type    = "LoadBalancer"
    service_from    = [{ cidr = "192.0.2.0/24" }]
    database_to     = [{ cidr = "10.0.20.0/24" }]
  }
}
```

Its output `control_address` is the one address.

## 6. Admin commands

The admin commands run inside the pod, which reaches the admin listener on its own loopback with its own admin key.
Nothing outside the pod needs the key:

```sh
kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control machines
```

Every command of [the compose page](rpa-control.md) works the same way, with `kubectl -n rpa exec
deploy/rpa-browser-control --` in place of `docker compose exec control`:

```sh
kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control token --pool erp
kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control key create --pools erp
kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control key list
kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control revoke <name>
```

With two replicas, `kubectl exec deploy/...` picks either pod, and either works: the one that does not lead passes the
command on to the leader ([8. Two replicas](#8-two-replicas)).

A token or a client key is printed once. Then go on with [the RPA Control credential](rpa-control.md#7-the-rpa-control-credential-in-n8n)
and [the Windows machine](rpa-control.md#8-install-the-windows-machine) as on the compose page.

- **Who may run them**: whoever may `exec` into pods of the namespace. Give that right (`pods/exec`) to administrators
  of RPA Control only.
- **Turn the admin key off** when you are done: remove `control.adminKey` from the values and upgrade, then delete the
  Secret `rpa-control-admin`. To turn it on again, make a new key (section 3) with a new `expires`.
- **The admin listener on the network.** With `networkPolicy.enabled` the admin listener (8081: admin API and
  `/metrics`) listens on the pod's address behind its own NetworkPolicy and the Service `rpa-browser-control-admin`.
  Only the pods and namespaces in `control.networkPolicy.admin.from` reach it, for example your Prometheus with
  `control.serviceMonitor.enabled`; an address range is refused. The RPA Control pods also reach each other's admin
  listener (and no other port of each other): with two replicas the one that does not lead passes admin requests on to
  the one that leads. That hop is encrypted and authenticated under a key the replicas share through the database, so
  the caller's admin key or console cookie and the answers do not cross the network in the clear between the replicas.
  Without `networkPolicy.enabled` it stays on the pod's loopback. Never admit n8n: n8n runs user code.
- **The console for administrators**, with single sign-on: `control.console` in the values, an Ingress of yours to
  the admin Service, and your ingress controller in `control.networkPolicy.admin.from`. See
  [The RPA Control console with single sign-on](rpa-control-console.md#on-kubernetes).

## 7. Upgrade and roll back

**Upgrade.** Set `control.image.tag` (and the browser's `image.tag`) to the new version and run the same
`helm upgrade`. The migration Job runs first, with the new image. With one replica the old pod then stops before the
new one starts: the machines connect again on their own within a minute, and a run that goes through RPA Control at
that moment fails as when a connection drops, so upgrade when no bot runs. With two replicas the pods are replaced one
at a time and the other replica leads meanwhile ([8. Two replicas](#8-two-replicas)). With
`control.database.migrate.enabled: false`, run the migration step yourself first (`entrypoint.sh migrate`, with the
owner's URL in `RPA_CONTROL_DATABASE_URL_FILE` and the pods' `RPA_CONTROL_PUBLIC_HOSTS`): RPA Control refuses to start on a schema behind its build.

**Roll back by one release.** Migrations only add, so the previous release can run on the new schema, but it refuses
to start on it until you allow it. Run `helm upgrade` with the previous `control.image.tag` and
`control.database.allowNewerSchema: true` (`RPA_CONTROL_ALLOW_NEWER_SCHEMA`); `helm rollback` alone restores the old
values without that switch. Turn the switch off again when you roll forward.

**A new certificate, admin key or audit key** in an existing Secret: RPA Control reads files at start only, so run
`kubectl -n rpa rollout restart deploy/rpa-browser-control`.

**Back up and restore** the database and the Secrets: [Backup and restore](../reference/backup-and-restore.md).

## 8. Two replicas

Set `control.replicas: 2` in the values (with the `k8s-browser` module, `replicas = 2` in `control`; on ECS,
`desired_count = 2`, [below](#amazon-ecs)) and upgrade. One replica leads; the other stands by and takes over. It is
the one value to change, on a release with `networkPolicy.enabled` (below).

- **What it gives.** When a replica dies, is drained off its node or is restarted for an upgrade, the other replica
  takes the lead and the machines and n8n connect to it: expect that about 10 seconds after a replica is lost, and a
  few seconds after each stop of a rolling update. A desktop run in flight goes on through the new leader, and a step
  is not done twice, when it runs on a resumable data channel (the machine, n8n and RPA Control all support it) and
  the new leader is there within the run's lease, 60 s by default
  ([Resumable data channel](../reference/rpa-control-protocol.md#resumable-data-channel)). Any other run in progress
  at that moment ends with an unknown outcome and is not run again by itself.
- **What it does not give.** More capacity: one replica serves at a time, which is also why the chart refuses a third.
  And nothing for the database: PostgreSQL is the one store of both replicas, and while it is down no replica leads
  (the leader stops serving 7 s after it last reached the database). Give the database its own high availability, a
  managed service across zones or a replicated cluster. To size the leader for your fleet, see
  [Capacity](../reference/capacity.md): 1,000 machines and 100 runs at once, measured, with a failover under that load.
- **Needs `networkPolicy.enabled`.** The replica that does not lead passes admin requests (the `control` commands, the
  console) on to the leader's admin listener, encrypted. The chart puts the admin listener on the pod's address only
  behind its NetworkPolicy (otherwise on the loopback, out of the other pod's reach), so it refuses two replicas
  without it. The policy lets the two pods reach each other's admin port (8081) and no other port of each other; the
  admin listener is never on the Service the machines reach.
- **What the chart does with two.** A rolling update replaces one pod at a time and never takes both down; the
  PodDisruptionBudget keeps one up while a node drains (keep `control.podDisruptionBudget.maxUnavailable` at 1); the
  pods prefer two nodes, softly, so a cluster with one node still runs both (`control.affinity` of your own replaces
  that). Readiness is `/healthz` on both pods, the one that does not lead included: a readiness true only on the leader
  would leave the other never ready, and a rolling update would never complete. Both pods are endpoints of the Service.
  The migration Job runs once per install or upgrade, whatever the count.
- **The balancer in front.** Whatever carries the one address to the pods (the `LoadBalancer` Service and kube-proxy,
  your ingress, the ECS module's load balancer) must give each new connection to either replica, round robin or at
  random, with no session stickiness, and never by least connections, least outstanding requests or response time
  (ingress-nginx's `ewma`). The replica that does not lead answers at once and holds no connection, so such a balancer
  would send it every retry and the clients would never reach the leader. kube-proxy picks at random, or round robin in
  IPVS mode; do not set an IPVS scheduler by least connections. Its health check, if it has one, is `GET /healthz` on
  the service listener, which both replicas pass. TLS stays where it is: passed through and ended in RPA Control
  (`control.tls.mode: pod`), or ended at your ingress (`proxy`).
- **What clients do.** The replica that does not lead answers `503` with `Retry-After: 1` and the error `not_leader`.
  Every client sends such a request again on a new connection: a run's channel open, a machine's data channel open or
  resume and its enrollment after 250 ms, within the time the request already has, and the machine's own connection
  after a short backoff of 0.5 s to 5 s ([Reconnecting](../reference/rpa-control-protocol.md#errors)). That is why the balancer
  must spread new connections over both replicas, round robin or at random and never by least connections, and must
  not keep a client on one replica. There is nothing to set on either side.
- **How long a failover takes.** By the lease's constants (`LEASE` in `images/control/src/leader.mjs`): the leader
  renews its lease every 3 s; a leader that has not renewed within 7 s stops serving and closes its connections; the
  other replica takes the lease 10 s after the last renewal. So after a replica is lost the other leads within 10 s,
  and after a planned stop (a rolling update, a drain, `kubectl delete pod`), which gives the lease up first, within
  3 s. The machines and n8n then connect on their next retry. Measured in CI on GitHub's runners (the end-to-end test
  `deploy/test/control-e2e.sh`: two replicas behind a round-robin balancer, a desktop run of 60 steps in flight each
  time), as an example of what to expect and not a bound. Every run finished with each step done once, and two
  replicas never led at once:
  - The leader killed: the other led 8.8 s later; the machine's connection and the run's channel were back 10.2 s
    after the kill.
  - The leader cut off from its database: it stopped leading after 5.6 s and the other led at 8.6 s; the connection
    and the channel were back at 9.8 s and 9.9 s.
  - A rolling restart, each replica stopped in turn: the other led 1.9 s and 0.7 s after each stop; the connection and
    the channel were back 3.2 s to 3.7 s after each stop.
  - Ten enrollments of ten went through the balancer.
- **Upgrade order.** `helm upgrade` as in [7. Upgrade and roll back](#7-upgrade-and-roll-back): the migration Job,
  then one pod at a time. Do not rotate a client key (`control key rotate`) or add a second line to the admin key file
  until every replica runs the new version: an older replica accepts only a client key's first value and does not start
  with two lines in that file.
- **What you see on a failover.** In the logs: the new leader logs `leading` with its `epoch`; a replica that stops
  leading logs `stopped leading` with a `reason` (`released`: a planned stop; `taken`: the other took over; `fenced`: it
  could not renew in time). In the metrics: `rpa_control_leader` is 1 on the leader and 0 on the other; alert when its
  sum over the two is not 1 for longer than 15 s. In the audit: one event `"event": "control.failover"` per takeover,
  with the `reason` (`released`, or `expired` with `alert: true`) and the old and new holder and epoch
  ([audit events](../reference/audit-events.md)). More: [Two replicas](../../images/control/README.md#two-replicas)
  in RPA Control's README.

## 9. What is not there yet

- **More than two replicas.** `control.replicas` takes 1 or 2. One replica serves at a time, so a third would add no
  capacity, only another replica answering `503`.
- **No database in the chart.** Bring your own PostgreSQL; the chart only reaches it.
- **The console through Terraform.** The `k8s-browser` module's `control` input and the `aws-ecs-control` module
  have no console values: turn the console on with the chart.

## Amazon ECS

The `aws-ecs-control` module runs RPA Control as one Fargate task in an existing ECS cluster, next to an n8n on ECS,
behind a load balancer on 443 ([module README](../../deploy/terraform/modules/aws-ecs-control/README.md),
[example](../../deploy/terraform/examples/ecs-control)). The one address rule is the same; the module's
`control_address` output is that address, and its `notes` output lists what is left after `terraform apply`.

```hcl
module "rpa_control" {
  source = "../../modules/aws-ecs-control"

  vpc_id       = "vpc-0123456789abcdef0"
  subnet_ids   = ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
  cluster_arn  = "arn:aws:ecs:eu-west-1:111122223333:cluster/n8n"
  image        = "ghcr.io/jb-n8n/rpa-control:<version>"
  public_hosts = ["rpa.example.com"]

  load_balancer = {
    type          = "network"
    allowed_cidrs = ["192.0.2.0/24"]
  }
  n8n_security_group_ids     = ["sg-0123456789abcdef3"]
  platform_egress_cidrs      = ["0.0.0.0/0"] # 443 to the registry, Secrets Manager and CloudWatch Logs: behind a NAT gateway, or the endpoints' subnets
  tls_certificate_secret_arn = "<ARN of the certificate chain's secret>"
  tls_key_secret_arn         = "<ARN of the key's secret>"

  rds             = { admin_security_group_ids = ["sg-0123456789abcdef4"] }
  database_ca_pem = file("eu-west-1-bundle.pem")

  admin_key_secret_arn = "<ARN of the admin key's secret>"
  admin_key_expires    = "2027-01-31T18:00:00Z"
}
```

- **What reaches it.** Only TCP 443 on the load balancer, from `load_balancer.allowed_cidrs` (the machines) and n8n's
  security groups; the task's 8080 only from the load balancer. The admin listener is never behind the load balancer.
- **Where TLS ends.** `type = "network"` (the default): TLS passes through and RPA Control serves it with the
  certificate and key in Secrets Manager, as TLS in the pod above; client address preservation puts each machine's
  address on the connection, and no proxy is trusted. `type = "application"`: the load balancer ends TLS with an ACM
  `certificate_arn` and appends the address it saw to `X-Forwarded-For`, and the module trusts the load balancer's
  subnets (`RPA_CONTROL_TRUSTED_PROXIES`). The trusted ranges must hold only the load balancer, so the module needs
  `load_balancer.subnet_ids` of its own there, none of the task's `subnet_ids`, and refuses the plan without them.
- **Secrets.** Each secret is a Secrets Manager ARN; no input takes a secret value, so none is in the plan or the state.
  Make them from the files of [section 3](#3-the-secrets) before you remove those, each holding the value alone as its
  whole SecretString: `aws secretsmanager create-secret --name rpa-control-tls-chain --secret-string file://chain.pem`,
  the same for `key.pem` (`tls_key_secret_arn`), `admin-key` (`admin_key_secret_arn`) and `hmac-key`
  (`audit_hmac_key_secret_arn`). Each command prints the ARN to give the module.
  ECS has no secret files: a short shell at the start of the container writes each secret to a file on the task's own
  storage and removes it from the environment before RPA Control starts. That is why the module runs on Fargate only
  ([Secrets as files](../../deploy/terraform/modules/aws-ecs-control/README.md#secrets-as-files)).
- **The database.** With `rds`, the module makes an encrypted, Multi-AZ PostgreSQL and the two role passwords; you make
  the roles once ([Database roles on RDS](../../deploy/terraform/modules/aws-ecs-control/README.md#database-roles-on-rds)).
  Or give `database_url_secret_arn` and `migrate_database_url_secret_arn` for a database you run.
- **Admin commands.** The task has no ECS Exec (that needs a task role, and the task has none), and its admin listener
  stays on its loopback. To run the commands, set `admin_security_group_ids` to a bastion's security group, then from your computer
  forward a port through the bastion to the task's address (`aws ecs describe-tasks`), for example with
  `aws ssm start-session --document-name AWS-StartPortForwardingSessionToRemoteHost`, and run
  `npx n8n-nodes-rpa control machines --admin-key-file admin-key` against `http://127.0.0.1:8081`, with the admin key
  in a file only you can read: unlike on Kubernetes, these commands run on your computer and need a copy, which
  `aws secretsmanager get-secret-value --secret-id <its ARN> --query SecretString --output text > admin-key` writes. Remove `admin_security_group_ids` again when you are done.
- **Audit delivery.** Set `audit_url` (the collector's `https://` address), `audit_hmac_key_secret_arn` (a secret
  holding the key of [section 3](#3-the-secrets)) and `audit_cidrs` (where the collector is: the task's only egress to
  it, on the address's port). `audit_ca_pem` holds the CA of a collector whose certificate a private CA issued. Without
  `audit_url` the events stay in RPA Control's database.
- **Upgrade.** Change `image` to the new version and apply. The task's `migrate` container runs the migrations with the
  owner role first; with one task the old task stops before the new one starts, as on Kubernetes. Roll back by one
  release with the previous `image` and `allow_newer_schema = true` (`RPA_CONTROL_ALLOW_NEWER_SCHEMA`), and set it back
  to `false` when you roll forward.
- **Two tasks.** `desired_count = 2` (1 or 2; [8. Two replicas](#8-two-replicas) says what it gives and what not). A
  deployment replaces one task at a time (minimum healthy 50 %, maximum 100 %). The target group checks `/healthz`,
  which both tasks pass, and an application load balancer balances round robin (a network load balancer spreads by
  connection). Fargate spreads the two tasks over the Availability Zones of `subnet_ids`: give it subnets in two zones.
  With `admin_security_group_ids` the tasks may reach each other's admin listener (8081) and no other port of each
  other, so a command sent to either task works; without it the admin listener stays on each task's loopback. Each
  task's `migrate` container runs before the task serves; the second finds every migration applied.
