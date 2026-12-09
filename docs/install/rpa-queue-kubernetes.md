# RPA Queue on Kubernetes

**For:** the platform operator who runs the work queues on a cluster. **What:** RPA Queue with the Helm chart, from the database to a queue key and the credential in n8n.

RPA Queue holds the work queues that browser bots and desktop bots both use. n8n adds items to a queue, and a
workflow takes them one at a time, for example with the RPA Queue Trigger.

The `rpa-browser` Helm chart installs RPA Queue beside the browser service, in the same release. The
[`k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md#rpa-queue) Terraform module installs that chart.
Only n8n's pods connect to RPA Queue, from inside the cluster. It has no load balancer and no Ingress. On Amazon ECS,
a Terraform module installs it: [RPA Queue on Amazon ECS](rpa-queue-ecs.md).

On this page, put your namespace in place of `rpa` and your release in place of `rpa-browser`. RPA Queue's objects are
named after the release: `rpa-browser-queue` (the Deployment and its Service), `rpa-browser-queue-admin` (the admin
listener's Service) and `rpa-browser-queue-migrate` (the migration Job).

## 1. What you need

- **The `rpa-browser` chart installed, or ready to install.** RPA Queue is its `queue` section
  ([chart README](../../deploy/helm/rpa-browser/README.md#rpa-queue)). It is off by default, so a release without it
  upgrades in place.
- **A CNI that enforces NetworkPolicy.** The chart's policies let only n8n's pods reach RPA Queue.
- **A PostgreSQL database for RPA Queue alone.** It may be on the PostgreSQL server n8n uses, as a database and two
  roles of its own. It is never n8n's database and never RPA Control's. RPA Queue refuses a database that RPA Control
  owns.
- **A certificate for RPA Queue's name in the cluster**, `rpa-browser-queue.rpa.svc.cluster.local`, from a certificate
  authority you run, for example a cert-manager CA issuer. n8n checks the certificate against that name. Keep the CA's
  certificate for the credential in n8n (step 6). For a trial, the commands of
  [the compose page](rpa-control.md#2-the-secret-files-and-env) make a CA and a certificate: use RPA Queue's name in
  place of `rpa.example.com`, in the `-subj` and the `subjectAltName` lines. Such a certificate has an end (365 days
  there), and renewing it is yours to do.
- **The image** `ghcr.io/jb-n8n/rpa-queue`, released with `rpa-browser` under the same version and tag.

## 2. The database and the secrets

1. Make RPA Queue's database and its two roles as [RPA Control's page](rpa-control-kubernetes.md#2-the-database)
   shows, with `rpa_queue` in place of `rpa_control` in every name: the roles `rpa_queue_owner` and `rpa_queue_app` and
   the database `rpa_queue`. Work in a folder only you can read, for example `~/rpa-queue-secrets`. The psql commands
   run from a machine that can reach the database. A database in private subnets can be reached from a one-off pod in
   the cluster instead, as RPA Control's page shows (`kubectl -n rpa run psql --rm -it --restart=Never --image=postgres:17
   -- psql "<connection string>"`, with the password typed at the pod's terminal).
2. Write the two URLs into files, without typing a password:

   ```sh
   printf 'postgres://rpa_queue_app:%s@db.example.com:5432/rpa_queue?sslmode=verify-full\n' "$(cat app.pw)" > app.url
   printf 'postgres://rpa_queue_owner:%s@db.example.com:5432/rpa_queue?sslmode=verify-full\n' "$(cat owner.pw)" > owner.url
   ```

3. Put them in one Secret, with a key for each role. The service's pod mounts `url` alone. Only the migration Job
   mounts `owner-url`.

   ```sh
   kubectl -n rpa create secret generic rpa-queue-database --from-file=url=app.url --from-file=owner-url=owner.url
   ```

4. Put the certificate in a Secret: the chain with the server's certificate first, and its unencrypted key.

   ```sh
   kubectl -n rpa create secret tls rpa-queue-tls --cert=chain.pem --key=key.pem
   ```

5. Make the values RPA Queue makes itself, unless you ran the script with `--queue` on
   [RPA Control's page](rpa-control-kubernetes.md#3-the-secrets) already. Run it from a checkout of this repository,
   with `kubectl` on your cluster's context and `openssl`:

   ```sh
   deploy/scripts/rpa-secrets.sh --namespace rpa --queue
   ```

   It makes the Secret `rpa-queue`, with RPA Queue's admin key under `admin-key` and its audit signing key under
   `hmac-key`, the Secret `rpa-queue-metrics` with the token that `/metrics` asks for under `metrics-token` and
   nothing else (the one your monitoring stack needs), and the browser service's Secrets `rpa-browser-token` and `rpa-browser-metrics` when they are missing. Each value goes from
   `openssl rand` through a pipe into `kubectl create`, and none is written to a file or shown. A Secret that is there
   is kept as it is. The script ends with three lists: what it made, what it kept, and what is still needed from you,
   with the heading that says how. `--dry-run` prints the lists and makes nothing.
6. Remove the folder: `rm -f owner.pw app.pw app.url owner.url && cd && rmdir ~/rpa-queue-secrets`.

When your database's certificate comes from a CA of its own (Amazon RDS and Cloud SQL do: with `verify-full` and
Node.js's public authorities alone, the connection fails), add `&sslrootcert=/etc/rpa-queue/database-ca/ca.crt` to both
URLs. The chart mounts the file there from a ConfigMap that you make from the provider's CA bundle and name in
`queue.database.caConfigMap` (its `key` is `ca.crt`):

```sh
kubectl -n rpa create configmap rpa-queue-database-ca --from-file=ca.crt=<your provider's CA bundle>.pem
```

With the Terraform module, it is `database_ca = { config_map_name = "rpa-queue-database-ca" }` in the `queue` input.

The chart never creates a Secret and never takes a secret as a value. It mounts each one into the pod as a file.

## 3. The values

Add a `queue` section to the release's values file, beside the browser service's values. Its keys have the names of
the `control` section, without the keys only the Windows machines use. Every key is documented in
`deploy/helm/rpa-browser/values.yaml`. These are the ones every install sets:

```yaml
queue:
  enabled: true
  tls:
    existingSecret: rpa-queue-tls
  database:
    urlSecret:
      name: rpa-queue-database
    migrate:
      urlSecret:
        name: rpa-queue-database
        key: owner-url
  networkPolicy:
    database:
      to:
        - ipBlock:
            cidr: 10.0.20.0/24
```

- `queue.networkPolicy.database.to` is where the database is. Besides it, RPA Queue may connect only to DNS, to the
  audit collector and the console's identity provider when you turn those on, to RPA Control when it follows a
  pool's machines ([below](#follow-the-machines-of-a-windows-pool)), and with two replicas to the other replica's admin
  listener (8081).
- The service listener admits the pods of `n8n.podSelector`. The RPA Queue Trigger runs on n8n's main instance. When
  `n8n.podSelector` names the workers only, list the main instance in `queue.networkPolicy.service.from`, by its labels:

  ```yaml
  queue:
    networkPolicy:
      service:
        from:
          - podSelector:
              matchLabels:
                app.kubernetes.io/name: n8n
                app.kubernetes.io/component: main
  ```

  These peers are taken as they are. When n8n runs in another namespace, add a `namespaceSelector` beside the
  `podSelector`, as in `n8n.namespaceSelector`.

- `queue.publicHosts` is empty by default. n8n then reaches RPA Queue at its Service,
  `https://rpa-browser-queue.rpa.svc.cluster.local`. Set it when your cluster's domain is not `cluster.local`, or to
  give RPA Queue a name of your own.
- `queue.serviceMonitor` scrapes `/metrics` on the admin listener, which serves HTTPS with RPA Queue's certificate,
  checked against the first public host. For a certificate from a private CA, name a ConfigMap with that CA's
  certificate in `queue.serviceMonitor.caConfigMap` (with the `k8s-browser` module,
  `service_monitor.ca_config_map = { name = "rpa-ca" }`), never the TLS Secret
  ([Monitoring](../reference/monitoring.md)). It needs `queue.metricsToken.existingSecret: rpa-queue-metrics` and your
  Prometheus pods in `queue.networkPolicy.admin.from`.
- `queue.replicas` is 1 by default. Set 2 to keep RPA Queue up while a pod is replaced: one pod leads and the other
  takes over. Both are endpoints of the Service, so about half of n8n's first tries reach the one that does not lead,
  which answers `503 not_leader`; the RPA node and the RPA Queue Trigger ask again on a new connection within a
  fraction of a second. The balancer in front must spread new connections over both, as for
  [RPA Control](rpa-control-kubernetes.md#8-two-replicas).
- `queue.image.tag` is not set. RPA Queue takes the browser's `image.tag`, so a new browser tag also upgrades RPA Queue.
  With `queue.enabled`, that tag must be this release or a later one: no `rpa-queue` image has an earlier tag. To keep
  an earlier browser tag, set `queue.image.tag` to this release.
- `queue.audit`, `queue.console` and `queue.adminKey` work as the `control` keys of the same name. The audit key and
  the admin key are in the Secret `rpa-queue` of section 2: `queue.audit.hmacKeySecret.name: rpa-queue` with
  `queue.audit.url`, and `queue.adminKey.existingSecret: rpa-queue` with `queue.adminKey.expires`
  ([below](#5-make-a-queue-key)). For events sent to
  an n8n webhook from inside the same cluster, see
  [the note on RPA Control's page](rpa-control-kubernetes.md#audit-delivery): `queue.networkPolicy.audit.to` must hold
  the load balancer's addresses, and the webhook needs its own authentication, because the browser's pages leave the
  cluster from the same NAT address as RPA Queue.

With RPA Control in the same release, the chart checks that RPA Queue has a database, a certificate and an admin key of
its own. It refuses to render otherwise and says which value to change.

## 4. Install

```sh
helm upgrade --install rpa-browser deploy/helm/rpa-browser -n rpa -f values.yaml --wait
```

The migration Job applies the schema first, with the owner role. `--wait` returns once the pods are ready. When Helm
fails or times out, read why. RPA Queue stops at start with one line that names the setting or the file that is wrong.

```sh
kubectl -n rpa logs job/rpa-browser-queue-migrate
kubectl -n rpa logs deploy/rpa-browser-queue
```

With Terraform, set the module's `queue` input. Its output `queue_address` is the address for the credential in n8n
([module README](../../deploy/terraform/modules/k8s-browser/README.md#rpa-queue)).

## 5. Make a queue key

There is one way to make queues: `queue-key` for the first queue and its key, then the `control` commands for every
queue and key after it.

**The first queue and its key.** Run `queue-key` in the RPA Queue pod. It makes the queue and prints one client key
for it, once:

```sh
kubectl -n rpa exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 40
```

- `--feeds browser` says that browser bots work the queue's items. A queue for desktop bots names its Windows pool
  instead: `--feeds pool:<name>`. What a queue feeds never changes.
- `--limit 40` is the most runs at once for everything that feeds the browser service. The first queue that feeds the
  browser sets it. Later queues for the browser leave it out, or give the same number.
- Set it to what the browser service takes at once at its largest: `autoscaling.max` times `sessionsPerReplica`. 40 is
  the chart's defaults, 10 pods with 4 sessions each. Runs can then start on pods the autoscaler adds. With
  `autoscaling.mode: none`, use `replicas` times `sessionsPerReplica`. For a Windows pool, use the number of machines
  in the pool.
- RPA Queue hands out an item only while fewer runs are in progress. The rest waits in the queue and not on an n8n
  worker.

The key looks like `rpa_ck_…@rpa-browser-queue.rpa.svc.cluster.local`: the key, then `@` and RPA Queue's address.

`queue-key` needs no admin key. Whoever may `exec` into the namespace's pods may run it, so give that right
(`pods/exec`) to administrators only.

**Every queue and key after it.** These are the `control` commands
([RPA Queue and RPA Control](../../images/control/README.md)), which need RPA Queue's admin key. Turn it on with the key
the script made in section 2, with a time when it stops working, and run the same `helm upgrade`:

```yaml
queue:
  adminKey:
    existingSecret: rpa-queue
    expires: "2027-01-31T18:00:00Z"
```

Then make a queue, and a client key that names every queue a team works:

```sh
kubectl -n rpa exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh control queue create orders --feeds browser
kubectl -n rpa exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh control key create --queues invoices,orders
```

`control queue create` makes a queue without a key, with the same `--feeds` and `--limit` as `queue-key`.
`control key create --queues` prints a client key once, for the queues it names, which may feed different things.
Give each team a key of its own. To change a limit later, use `control feeds set browser --limit <n>`.
After its time the admin key stops working: set a later `expires` and upgrade when you need it again.

## 6. Connect n8n

1. In n8n, open **+ → New credential → RPA Queue**.
2. **RPA Queue URL**: `https://rpa-browser-queue.rpa.svc.cluster.local`, the address after the `@` of the key.
3. **Client Key**: the whole line `queue-key` printed.
4. **CA Certificate**: the certificate of the CA that issued RPA Queue's certificate, in PEM.
5. Save. The work queue operations of the RPA node and the RPA Queue Trigger use this credential.

The setup command makes the same credential and tests it: `setup --queue <address> --queue-ca-file <file>`, with the
key in the environment variable `RPA_QUEUE_KEY` ([The setup command](../reference/operator.md#the-setup-command)).

If n8n has an instance policy with `services.queue` or `services.control`, add RPA Queue's address to `services.queue`
before you connect n8n: with `services.control` alone, every RPA Queue credential is refused, even at an address that
list holds ([RPA Queue addresses](../reference/instance-policy.md#rpa-queue-addresses)). Build the workflows that add and work the items as
[Many items and long work](../guides/long-work.md#work-queues) says.

### Mail the items in review

An item whose bot failed after a write may have gone out, or whose lock ran out, waits in review for a person. The
shipped workflow **RPA: Operations** mails each one once, with how to decide it
([RPA: Operations](../reference/templates.md#rpa-operations)). Its **List review items** node reads them with an
**RPA Queue** credential, and it sees only the queues that credential's client key names. Without that credential the
review mail is off.

1. Give it a key that names every queue to watch: the key of section 5 when it names them all, or a new one,
   `control key create --queues invoices,orders` (section 5). Save it as an RPA Queue credential, as above.
2. Run `npx n8n-nodes-rpa setup --alerts <address>`, with `--url` and the API key as for the rest of setup
   ([The setup command](../reference/operator.md#the-setup-command)). It sets the address on **Send alert**, puts your
   project's RPA Queue credential on **List review items** when the project has exactly one, and publishes the
   workflow. When it says `List review items has no RPA Queue credential`, pick the credential on that node in n8n.
   By hand: on **List review items**, pick the credential, then publish the workflow.
3. Check it: open **RPA: Operations** in n8n, open **List review items** and click **Execute step**. It ends without
   an error, with one item for each item in review, or with no item when none is. An error names the cause
   ([List Review Items](../reference/errors.md#list-review-items)).

## 7. Upgrade

1. Set the browser's `image.tag` to the new version, and `queue.image.tag` too if you pinned it.
2. Run the same `helm upgrade`. The migration Job runs first, with the new image.

With one replica the old pod stops before the new one starts. n8n's requests in that time fail and are tried again. A
claimed item stays claimed under its lock. With two replicas the pods are replaced one at a time.

To roll back by one release, run `helm upgrade` with the previous `queue.image.tag` and
`queue.database.allowNewerSchema: true`. Turn the switch off again when you roll forward.

RPA Queue reads its certificate at start. After you renew the Secret, run
`kubectl -n rpa rollout restart deploy/rpa-browser-queue`.

## 8. Remove

1. Stop the workflows that use the RPA Queue credential.
2. Set `queue.enabled: false` and run the same `helm upgrade`. The chart removes RPA Queue's objects.
3. The database and the Secrets stay. Back up the database if you need its items, then drop it and delete the Secrets.

## Follow the machines of a Windows pool

This is off by default. Turn it on when a queue feeds a pool whose machines are not always on, such as one physical
machine that is off at night. RPA Queue then asks RPA Control how many machines of each pool its queues feed are
online and free. It hands out an item of a pool only while one of its machines can take it. While the machines are
off, the items wait in the queue untouched: no attempt and no deferral is spent. Every rule is in
[Following a pool's machines](../../images/control/README.md#following-a-pools-machines).

RPA Queue asks, and RPA Control answers. RPA Control never connects to RPA Queue and holds no key of it.

1. Make a read-only client key on RPA Control for every pool the queues feed. This needs RPA Control's admin key. The
   key goes from the command into a file that only you can read, and from there into a Secret:

   ```sh
   (umask 077 && kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control key create --read-only --pools finance | tail -n 1 > control-key)
   kubectl -n rpa create secret generic rpa-queue-control-key --from-file=client-key=control-key
   rm control-key
   ```

   The key reads the machines and the capacity of those pools, and RPA Control refuses it everything else. RPA Queue
   takes a read-only key only: with any other key it hands out nothing to the pool and says why.
2. If a private CA issued RPA Control's certificate, put that CA's certificate in a ConfigMap. RPA Queue then trusts
   that CA alone for RPA Control.

   ```sh
   kubectl -n rpa create configmap rpa-control-ca --from-file=ca.crt=ca.pem
   ```

3. Add three values and run the same `helm upgrade`:

   ```yaml
   queue:
     control:
       url: https://rpa.example.com
       keySecret:
         name: rpa-queue-control-key
       caConfigMap:
         name: rpa-control-ca   # only with a private CA
   ```

- `queue.control.url` is RPA Control's one address, the first of `control.publicHosts` and the address after the `@`
  of the key. The chart does not guess it: the name of RPA Control's Service is not the name in its certificate. RPA
  Queue does not start with a key made for another address.
- **The network path, with RPA Control in the same release** and `control.tls.mode: pod`: the chart adds one
  NetworkPolicy, `rpa-browser-queue-control`. It lets RPA Queue's pods connect to RPA Control's pods on the service
  listener (8080), and RPA Control's policy admits them there. Nothing else changes. RPA Control's pods get no path to
  RPA Queue: RPA Queue's service listener still admits n8n's pods only. The address must lead to RPA Control's
  Service inside the cluster, as for n8n: make `rpa.example.com` resolve to the Service, for example with a CoreDNS
  rewrite ([TLS in the pod](rpa-control-kubernetes.md#tls-in-the-pod)).
- **The network path, otherwise** (RPA Control elsewhere, or behind your ingress with `control.tls.mode: proxy`): set
  `queue.networkPolicy.control.to` to where RPA Queue reaches RPA Control, for example its load balancer's range or
  your ingress controller's pods. The chart opens that one path, on the port of `queue.control.url` only. Let RPA
  Queue's pods in on RPA Control's side too: in its load balancer's allowed ranges or its firewall.

Without `queue.control.url` the chart renders exactly as before, and the chart refuses the other values without it.
`control feeds list` in RPA Queue then shows each pool's machines online, or why the pool cannot be followed.

To turn it off, remove the values and run `helm upgrade`. Then delete the Secret, and revoke the key on RPA Control
with `control key revoke <id>`.

**With Terraform**, steps 1 and 2 are the same. For step 3, add `control` to the module's `queue` input and run
`terraform apply`:

```hcl
  queue = {
    # ... as before
    control = {
      url = "https://rpa.example.com"
      key = { secret_name = "rpa-queue-control-key" }
      ca  = { config_map_name = "rpa-control-ca" } # only with a private CA
      to  = [{ cidr = "10.0.30.0/24" }]           # where RPA Control is reached
    }
  }
```

`url`, `key`, `ca` and `to` are the chart's `queue.control.url`, `queue.control.keySecret`,
`queue.control.caConfigMap` and `queue.networkPolicy.control.to`. Leave `to` out when the module's `control` input is
set with `tls_mode = "pod"` and `url` resolves to RPA Control's Service inside the cluster (the CoreDNS rewrite above).
When `url` resolves to a load balancer instead, set `to` to its addresses (the port is the one in `url`), and RPA Control must admit
RPA Queue's pods where they arrive from: their own addresses through an internal load balancer that keeps the client's
address (add them to RPA Control's `service_from`), the cluster's outbound address through a public one. The same-node
limit of [RPA Control's page](rpa-control-kubernetes.md#tls-in-the-pod) applies there too, so the Service route is the
one to use. To turn it off, remove `control` from `queue` and run `terraform apply`.
