# RPA Control on Kubernetes and Amazon ECS

**For:** the platform operator who runs RPA Control on a cluster or on Amazon ECS. **What:** RPA Control with the Helm chart or the ECS module, from the database and the secrets to two replicas.

RPA Control is the control service that connects the Windows machines that run desktop bots. The work queues are in
RPA Queue, which the same chart installs ([RPA Queue on Kubernetes](rpa-queue-kubernetes.md)).
[The compose install](rpa-control.md) runs RPA Control on one Docker host.
This page runs it the way a cluster runs other services: with the `rpa-browser` Helm chart (or the [`k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md) Terraform module, which installs that chart) on
Kubernetes, and with the `aws-ecs-control` Terraform module on Amazon ECS ([Amazon ECS](#amazon-ecs), at the end).

**One address.** The Windows machines (`-ControlUrl`), RPA Control (the first entry of `control.publicHosts`, which the
chart passes as `RPA_CONTROL_PUBLIC_HOSTS`) and the RPA Control credential in n8n (**RPA Control URL**) use the same
`https://host[:port]`, for example `https://rpa.example.com`. Write the port only when it is not 443. RPA Control binds
the client keys it makes to that address, and there is no `http://` address for the machines or for n8n. On this page,
put your own name in place of `rpa.example.com`, your namespace in place of `rpa` and your release in place of
`rpa-browser`. RPA Control's objects are named after the release: `rpa-browser-control` (the Deployment and the service
listener's Service), `rpa-browser-control-admin` (the admin listener's Service, with `networkPolicy.enabled`) and `rpa-browser-control-migrate` (the
migration Job).

## 1. What you need

- **The `rpa-browser` chart installed, or ready to install.** RPA Control is a section of the same chart
  ([chart README](../../deploy/helm/rpa-browser/README.md)), off by default: the browser service's values stay as they
  are, and a release that does not turn it on upgrades in place.
- **A CNI that enforces NetworkPolicy.** The chart's policies are what keep everything but the machines away from the
  service listener and everything but your named pods away from the admin listener.
- **A PostgreSQL database for RPA Control alone**, reachable from the cluster, for example a managed one. It may be on
  the PostgreSQL server n8n uses, as a database and two roles of its own (section 2). RPA Control is tested on
  PostgreSQL 16, 17 and 18; it uses nothing newer than PostgreSQL 13, so 13 to 15 should work but are not tested. The
  chart does not run a database. For post-quantum key exchange on the link to it, use PostgreSQL 18 with `ssl_groups`
  naming the hybrid group `X25519MLKEM768` first (for example `X25519MLKEM768:X25519:prime256v1`): RPA Control's
  client offers it. On 16 and 17, which cannot select a hybrid group, that link works and stays classical.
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
administrator of the database server. (With the `aws-ecs-control` module's `rds`, the module makes the database and
the passwords: follow [its README](../../deploy/terraform/modules/aws-ecs-control/README.md#database-roles-on-rds)
instead.)

Work in a folder only you can read, where the secrets of this page are made as files, so that none is on a command
line or in your shell history. Make the two passwords there, as hex, which a URL takes without encoding, then connect
with psql as the administrator (psql asks for the administrator's password):

```sh
mkdir -m 700 ~/rpa-control-secrets && cd ~/rpa-control-secrets
for r in owner app; do openssl rand -hex 32 | tr -d '\n' > $r.pw; done
psql "host=db.example.com dbname=postgres user=<administrator> sslmode=verify-full sslrootcert=<your provider's CA bundle>.pem"
```

(For a database whose certificate a public CA issued, psql 16 and later take `sslrootcert=system`.) The commands run
from a machine that can reach the database. A database in private subnets is usually reachable only from inside the
VPC, and a one-off pod in the cluster does the same job. psql asks for the administrator's password at the pod's
terminal, so it is on no command line, and the pod and its history go when you leave psql:

```sh
kubectl -n rpa run psql --rm -it --restart=Never --image=postgres:17 -- \
  psql "host=db.example.com dbname=postgres user=<administrator> sslmode=require"
```

The pod has no `owner.pw` and `app.pw`. In place of the two `` `cat` `` lines below, give each password in psql with
`\set owner_pw '<the contents of owner.pw>'`. Then, in psql, which reads each password from its file itself on your
own machine. `sslmode=require` encrypts the connection without checking the database's certificate, because the pod
has no CA file, which is why this is run inside the VPC only.

```sql
\set owner_pw `cat owner.pw`
\set app_pw `cat app.pw`
CREATE ROLE rpa_control_owner LOGIN PASSWORD :'owner_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE rpa_control_app   LOGIN PASSWORD :'app_pw'   NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\unset owner_pw
\unset app_pw
GRANT rpa_control_owner TO CURRENT_USER;
CREATE DATABASE rpa_control OWNER rpa_control_owner;
REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
GRANT CONNECT ON DATABASE rpa_control TO rpa_control_app;
\connect rpa_control
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT USAGE ON SCHEMAS TO rpa_control_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_control_app;
-- On some managed services the public schema belongs to the service's admin role, not to the database's owner:
GRANT CREATE ON SCHEMA public TO rpa_control_owner;
GRANT USAGE ON SCHEMA public TO rpa_control_app;
```

These are the statements of `images/control/migrations/0001_init.sql`, in an order that works on a managed PostgreSQL
(Amazon RDS, Cloud SQL, Azure), where the administrator is not a superuser: `GRANT rpa_control_owner TO CURRENT_USER`
lets the administrator make the database for the owner and set the owner's default privileges, and is harmless for a
superuser. The two grants on the schema `public` let the owner create the tables and the runtime role use them, also where
the service's admin role owns that schema (Azure Database for PostgreSQL), and change nothing where the owner has these
rights already. Keep the server's `log_statement` at `none` (the usual default) while you run them: with `ddl`, `mod` or
`all` the server would log the passwords.

Each role connects with a `postgres://` URL, password included. Write the two URLs into files the same way, without
typing a password:

```sh
printf 'postgres://rpa_control_app:%s@db.example.com:5432/rpa_control?sslmode=verify-full\n' "$(cat app.pw)" > app.url
printf 'postgres://rpa_control_owner:%s@db.example.com:5432/rpa_control?sslmode=verify-full\n' "$(cat owner.pw)" > owner.url
```

(`printf` is the shell's own, so the password is not on a command line.) With `sslmode=verify-full`, RPA Control checks
the database's certificate and its name against the public certificate authorities built into Node.js. When your
provider's certificate chains to a CA of its own (Amazon RDS and Cloud SQL do), add
`&sslrootcert=/etc/rpa-control/database-ca/ca.crt` to both URLs, where the chart mounts that CA certificate
([3. The secrets](#3-the-secrets)), and leave `control.database.caConfigMap` out otherwise. (Hex passwords need no
percent-encoding; a password of your own does, beyond letters, digits, `-`, `.`, `_` and `~`.)

## 3. The secrets

The chart never creates a Secret and never takes a secret as a value. Each secret comes from a Secret you make in the
release namespace (with the script and the commands below, or with External Secrets), and the chart mounts it into
the pod as a file: RPA Control refuses a secret in its environment. RPA Control takes four: two for the values RPA
makes itself, one for the database URLs and one for the certificate. Make them in the folder of section 2, and remove
it afterwards.

**The values RPA makes itself.** `deploy/scripts/rpa-secrets.sh` makes them. Run it from a checkout of this
repository, with `kubectl` on your cluster's context and `openssl`:

```sh
deploy/scripts/rpa-secrets.sh --namespace rpa --control --queue
```

- `rpa-control` holds RPA Control's admin key under `admin-key` and its audit signing key under `hmac-key`.
- `rpa-control-metrics` holds the token that `/metrics` asks for under `metrics-token`, and nothing else. Your
  monitoring stack reads it and needs read access to this Secret only. What else it may read is set by its own role
  ([What the Prometheus Operator can read](../reference/monitoring.md#what-the-prometheus-operator-can-read)).
- `rpa-queue` and `rpa-queue-metrics` hold the same for RPA Queue ([RPA Queue on Kubernetes](rpa-queue-kubernetes.md)). Leave `--queue`
  out when you do not install RPA Queue.
- `rpa-browser-token` holds the browser service's token under `token`, the one
  [the runbook](../deploy/kubernetes.md#4-create-the-token-secret) makes. A token Secret that is there stays as it is.
- `rpa-browser-metrics` holds the browser service's metrics token under `metrics-token`, with or without `--control` and `--queue`.

Each value is 32 random bytes from `openssl rand`, which go through a pipe into `kubectl create`. No value is written to
a file, put on a command line or shown on your terminal. The script makes a Secret only where it is missing. A Secret
that is there is kept as it is, whatever it holds, so you can run the script again. It ends with three lists: what it
made, what it kept, and what is still needed from you, with the heading of the page that says how. `--dry-run` prints
the lists and makes nothing.

The audit key signs every delivery to your SIEM ([Audit delivery](#audit-delivery)), and your collector checks the
signature with the same key. Give the collector a copy, read into a file in the folder of section 2:

```sh
kubectl -n rpa get secret rpa-control -o jsonpath='{.data.hmac-key}' | base64 -d > hmac-key
```

The admin key is for an install without the console, or for the time sign-in to the console does not work
([6. Admin commands](#6-admin-commands)). It lets the `control` commands make enrollment tokens and client keys, and
it works only while `control.adminKey` names it, until the time you set in `control.adminKey.expires`. The admin
commands run inside the pod, which reads the key from its own file, so you need no copy.

The script never replaces a value. For new ones, delete the Secret (`kubectl -n rpa delete secret rpa-control`), run
the script again and restart RPA Control ([7. Upgrade and roll back](#7-upgrade-and-roll-back)). That makes a new audit
key too, so give your collector the new copy.

**The database URLs**, one Secret with a key for each role, and the database's CA certificate when the URLs name it
(section 2):

```sh
kubectl -n rpa create secret generic rpa-control-database --from-file=url=app.url --from-file=owner-url=owner.url
kubectl -n rpa create configmap rpa-control-database-ca --from-file=ca.crt=<your provider's CA bundle>.pem
```

The service's pod mounts `url` alone. Only the migration Job mounts `owner-url`, so the service never sees the owner's
URL.

**The certificate**, with TLS in the pod (the chain, the server's certificate first, and its unencrypted key):

```sh
kubectl -n rpa create secret tls rpa-control-tls --cert=chain.pem --key=key.pem
```

Then remove the folder: `rm -f owner.pw app.pw app.url owner.url hmac-key && cd && rmdir ~/rpa-control-secrets`.

## 4. The values

Add a `control` section to the release's values file, beside the browser service's values. Every value is documented
in `deploy/helm/rpa-browser/values.yaml`, and every one this page does not set has a safe default. Three settings of
RPA Control are fixed at their defaults here and cannot be set through the chart or the ECS module: the service
listener's connection cap (8192), the audit retention (a delivered event is deleted after 30 days) and an audit
address read from a file (the chart takes the address as a value, with no query). These are the ones every install
sets:

```yaml
control:
  enabled: true
  publicHosts:
    - rpa.example.com
  database:
    urlSecret:
      name: rpa-control-database
    caConfigMap:
      name: rpa-control-database-ca
    migrate:
      urlSecret:
        name: rpa-control-database
        key: owner-url
  networkPolicy:
    database:
      to:
        - ipBlock:
            cidr: 10.0.20.0/24
```

`control.image.tag` is not set: RPA Control takes the browser's `image.tag`, since both are released under one version,
so a change of the browser's tag also upgrades RPA Control and runs its migration. Set `control.image.tag` (or
`control.image.digest`) only to pin RPA Control on its own, or when the browser's image is given by digest alone.
`control.database.caConfigMap` is there only when the
URLs name the CA (section 2). `control.networkPolicy.database.to` is where the database is. Besides it, RPA Control
may connect only to DNS, the audit collector and the console's identity provider (when you turn those on) and the
other replica's admin port. While `networkPolicy.enabled`, the chart refuses to render without it, and it refuses a
range that covers a cloud metadata address. `control.replicas`
is 1 by default; 2 keeps RPA Control up while a replica dies or is upgraded ([8. Two replicas](#8-two-replicas)).

**The console or the admin key.** With [the console](rpa-control-console.md) (`control.console`, as
[On Kubernetes](rpa-control-console.md#on-kubernetes) shows), administrators make enrollment tokens and client keys
in a browser after signing in, and the install needs no admin key. Without the console, turn on the admin key of
section 3:

```yaml
control:
  adminKey:
    existingSecret: rpa-control
    expires: "2027-01-31T18:00:00Z"
```

Then pick where TLS ends.

**Post-quantum key exchange.** Where TLS ends decides it. With `control.tls.mode: pod`, RPA Control's own TLS (Node.js
with OpenSSL 3.5) serves the machines and n8n, and agrees the hybrid group `X25519MLKEM768` on TLS 1.3 with every
client that offers it; other clients get classical key exchange. With `proxy`, your ingress controller's TLS library and
settings decide: for post-quantum key exchange it must allow TLS 1.3 and list `X25519MLKEM768` among its supported
groups (curves). Check your controller's documentation for how; the chart sets nothing there. In both modes a Windows
machine gets it only if its own TLS stack offers the hybrid group.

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
```

- `control.service.loadBalancerSourceRanges` are the machines' ranges. With `control.networkPolicy.service.from` empty,
  as here, the chart admits the same ranges to the service listener: with TLS in the pod, a `LoadBalancer` Service and
  `externalTrafficPolicy: Local` (the default) they are one rule. Set `control.networkPolicy.service.from` yourself
  when the load balancer does not pass the machine's address on (one that proxies TCP, so the pod sees the load
  balancer's own addresses) or when other ranges must reach the pod. n8n's pods (`n8n.podSelector`) are admitted to the
  service listener without being listed.
- Cloud load balancers take their options from `control.service.annotations`, for example a TCP (network) load balancer
  that keeps the client's address. A load balancer that ends TLS itself does not fit this mode: use the next one.
  On EKS with the AWS Load Balancer Controller, these annotations make an internal network load balancer
  with `ip` targets. With `ip` targets the client's address is kept only with the target group attribute
  `preserve_client_ip.enabled=true`, which the chart's source checks need, and the health check opens a TCP connection
  to the service listener
  ([the controller's annotation list](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/service/annotations/)):

  ```yaml
  control:
    service:
      annotations:
        service.beta.kubernetes.io/aws-load-balancer-type: external
        service.beta.kubernetes.io/aws-load-balancer-scheme: internal
        service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
        service.beta.kubernetes.io/aws-load-balancer-target-group-attributes: preserve_client_ip.enabled=true
        service.beta.kubernetes.io/aws-load-balancer-healthcheck-protocol: TCP
        service.beta.kubernetes.io/aws-load-balancer-healthcheck-port: traffic-port
        service.beta.kubernetes.io/aws-load-balancer-name: rpa-control   # optional, up to 32 characters
  ```

  A TCP check sees whether the pod takes connections. Whether RPA Control is ready is the readiness probe's to say:
  a pod that is not ready, or that is stopping, leaves the Service's endpoints, and the controller takes it out of the
  target group.
  `aws-load-balancer-type: external` hands the Service to the controller, so it must be installed. Set the annotations
  before the Service is created: the controller does not accept a change of type on an existing Service.
  Without the `aws-load-balancer-subnets` annotation (subnet IDs or names, one per Availability Zone), the controller
  finds the subnets by their tags: `kubernetes.io/role/internal-elb` for an internal load balancer and
  `kubernetes.io/role/elb` for an internet-facing one
  ([the controller's subnet discovery](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/deploy/subnet_discovery/)).
  **Health checks and the NetworkPolicy.** The service listener (port 8080) admits n8n's pods and the ranges in
  `control.networkPolicy.service.from`, and nothing else. A network load balancer's health checks come from its own
  private addresses, one per load balancer subnet
  ([AWS: target security groups](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/target-group-register-targets.html#target-security-groups)),
  and with `ip` targets they reach the pod's port 8080. Put the load balancer's subnets in
  `control.networkPolicy.service.from`, next to the machines' ranges (in the module: `service_from`). When
  `service.from` is empty, the chart copies `loadBalancerSourceRanges` into it (TLS in the pod, a `LoadBalancer` Service,
  `externalTrafficPolicy: Local`), so set it yourself with both.
  On AKS, these annotations make an internal Azure load balancer whose address is in the named subnet of the cluster's
  VNet. AKS turns `loadBalancerSourceRanges` into an allow rule of the cluster's network security group, and the last
  annotation adds the rule that denies every other source
  ([Azure: internal load balancer](https://learn.microsoft.com/azure/aks/internal-lb)):

  ```yaml
  control:
    service:
      annotations:
        service.beta.kubernetes.io/azure-load-balancer-internal: "true"
        service.beta.kubernetes.io/azure-load-balancer-internal-subnet: machines   # the subnet's name
        service.beta.kubernetes.io/azure-deny-all-except-load-balancer-source-ranges: "true"
  ```

  The cluster's identity needs the right to read and join that subnet and the nodes' subnet. With
  `externalTrafficPolicy: Local` the Azure load balancer checks each node's health check port, not the pod, so the
  service listener needs the machines' ranges and no range of the load balancer.
- n8n connects to the one address too. Inside the cluster the address must resolve to RPA Control's Service
  (`rpa-browser-control.rpa.svc.cluster.local`), not to the load balancer. A load balancer that keeps the client's
  address delivers a connection from a pod on the same node as RPA Control's pod to that node again with the pod's own
  address, and it times out, while a pod on another node connects. The credential then works or fails by where n8n's
  pod runs. Add a CoreDNS rewrite of `rpa.example.com` to `rpa-browser-control.rpa.svc.cluster.local`. n8n still
  checks the certificate against `rpa.example.com`. Without a rewrite, two cases differ. Through a public load balancer the
  connection comes back from the cluster's outbound address, which must then be in `loadBalancerSourceRanges` (and in
  `control.networkPolicy.service.from` if you set it). Through an internal one that keeps the client's address, n8n's
  pods on a node that runs an RPA Control pod cannot connect, so the rewrite is the way.
- **Keeping the rewrite on EKS.** CoreDNS on EKS is either a managed add-on or the default one that the cluster came
  with. `aws eks list-addons --cluster-name <name>` tells which: with `coredns` in the list it is managed, without it
  it is not. If it is not managed, edit the `coredns` ConfigMap in `kube-system` (`kubectl -n kube-system edit configmap
  coredns`) and the rewrite stays. If it is managed, the add-on puts back what you edit in its
  ConfigMap. Keep the rewrite in the add-on's configuration values instead: `corefile` holds the whole Corefile. Read
  the current one (`kubectl -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}'`), add
  `rewrite name exact rpa.example.com rpa-browser-control.rpa.svc.cluster.local` as the first line inside the `.:53`
  block, and apply it with `aws eks update-addon --cluster-name <name> --addon-name coredns --configuration-values
  file://coredns.json`, where the file is `{"corefile": "<the Corefile, with newlines as \n>"}`, or the same value in
  the `configuration_values` of an `aws_eks_addon` resource.
- **Keeping the rewrite on AKS.** AKS puts back what you edit in the `coredns` ConfigMap. Put the rewrite in the
  ConfigMap `coredns-custom` in `kube-system` instead, under a key that ends in `.override`, then restart CoreDNS
  ([Azure: customize CoreDNS](https://learn.microsoft.com/azure/aks/coredns-custom)). The managed AKS example's README
  has the two commands.
- RPA Control reads the certificate at start: after you renew the Secret, run
  `kubectl -n rpa rollout restart deploy/rpa-browser-control`. Renewing is yours to do: the chart and the module never
  renew a certificate. The trial CA of [the compose page](rpa-control.md#2-the-secret-files-and-env) lasts 365 days. Note when
  yours ends, and renew before it does.
- `control.tls.postQuantum` is one value, default `prefer`: a client that offers the hybrid post-quantum group
  `X25519MLKEM768` gets it, and any other client gets a classical group. With `require` RPA Control accepts TLS 1.3
  with a hybrid ML-KEM group only, so a machine or n8n that cannot do the hybrid exchange cannot connect. Which Windows
  builds and which Node.js versions can is in
  [Post-quantum cryptography](../reference/security.md#post-quantum-cryptography): check every machine and n8n before
  you set it. The probes' health command runs on the image's own Node.js, which offers the hybrid group, so it asks the
  service listener with `require` too. `require` applies to the service listener only: the admin listener keeps the
  default TLS settings. The chart refuses `require` with `control.tls.mode: proxy`: TLS then ends at the proxy, before RPA Control.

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
      name: rpa-control
    authorizationSecret:               # only for a collector that wants a token
      name: rpa-control-audit-authorization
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
- A collector that wants a token takes the whole `Authorization` value (`Bearer <token>`, with the scheme it names)
  from `control.audit.authorizationSecret`, a key of an existing Secret, mounted as a file like the HMAC key. Put the
  value in a file in the folder of section 2 and make a Secret of it:
  `kubectl -n rpa create secret generic rpa-control-audit-authorization --from-file=authorization=<that file>`. The
  chart refuses it without `control.audit.url`.
- `control.networkPolicy.audit.to` is where the collector is (with `networkPolicy.enabled`): the pod may connect there on
  the address's port (443 when it names none). The chart refuses an
  address without `hmacKeySecret.name`, without `networkPolicy.audit.to` while the NetworkPolicy is on, and a range that
  covers a cloud metadata address.
- **To an n8n webhook from inside the same cluster.** The address must be HTTPS, so it is n8n's public address, and
  the connection leaves the cluster and comes back through n8n's load balancer. `control.networkPolicy.audit.to` must
  hold the load balancer's addresses (one `ipBlock` per address or subnet, as it resolves from inside the cluster),
  because the pod may connect nowhere else. n8n's webhook sees the cluster's outgoing (NAT) address, and the browser's
  traffic to the internet leaves from that same address, so a load balancer allow-list that admits it also admits the
  pages the browser has open. Keep the webhook closed with authentication on the webhook and the events' signature
  checked in the workflow ([Checking the signature](../reference/audit-events.md#checking-the-signature)), or give RPA
  Control and n8n an outgoing address the browser's pods do not share. An application load balancer's
  addresses can change over time: when deliveries start failing with a connection error, compare
  `control.networkPolicy.audit.to` with the addresses again. The outbox keeps the events meanwhile and tries them again
  for 7 days. Events still not delivered then are given up and stay in the outbox.
- `kubectl -n rpa exec deploy/rpa-browser-control -- /opt/rpa-control/entrypoint.sh control audit` shows the backlog and
  the last delivery error, with the admin key on. Without it, the `rpa_control_audit_*` metrics show the backlog and
  the failures ([Audit events](../reference/audit-events.md)).

### Work queues

Work queues are not RPA Control's on Kubernetes. Install RPA Queue with `queue.enabled` in the same release, as
[RPA Queue on Kubernetes](rpa-queue-kubernetes.md) shows. RPA Control has no work queues.

## 5. Install

```sh
helm upgrade --install rpa-browser deploy/helm/rpa-browser -n rpa -f values.yaml --wait
```

Before the Deployment, a Job (`rpa-browser-control-migrate`, a Helm hook) applies the schema with the owner role.
`--wait` then returns once the pods are ready: RPA Control's, once it has checked the schema as the runtime role and
opened its listeners. When Helm fails or times out instead, read why: RPA Control stops at start with one line that
names the setting or the file that is wrong.

```sh
kubectl -n rpa logs job/rpa-browser-control-migrate
kubectl -n rpa logs deploy/rpa-browser-control
```

The Job stays only when the migration failed; Helm deletes it once it succeeded.

Point the DNS name at the load balancer's address (`kubectl -n rpa get service rpa-browser-control`, or your ingress),
then check that RPA Control answers. In the cluster, the health command the probes run exits 0:
`kubectl -n rpa exec deploy/rpa-browser-control -- node /opt/rpa-control/healthcheck.mjs`. Through the one address,
test the RPA Control credential in n8n. `control machines` ([6. Admin commands](#6-admin-commands)) asks inside the pod.

The readiness and liveness probes run the image's health command in every TLS mode. It reads the health token the
service writes to `/tmp/rpa-control/health-token` at start and asks `/healthz` with it. `/healthz` answers a request
without that token with `401`, the same in every state, so a check from outside the pod only shows that something
answers.

With Terraform, the `k8s-browser` module takes most of these values, the console's included (`control.console`), as
its `control` input (not `control.tls.postQuantum`, the PodDisruptionBudget or the scheduling values: for those, use
the chart)
([module README](../../deploy/terraform/modules/k8s-browser/README.md#rpa-control)):

```hcl
module "rpa_browser" {
  source = "../../modules/k8s-browser"

  namespace         = "rpa"
  token_secret_name = "rpa-browser-token"
  image             = { repository = "ghcr.io/jb-n8n/rpa-browser", tag = "<version>" }
  n8n_pod_selector  = { "app.kubernetes.io/component" = "worker" }

  control = {
    public_hosts                = ["rpa.example.com"]
    tls_mode                    = "pod"
    tls_secret_name             = "rpa-control-tls"
    database_url                = { secret_name = "rpa-control-database" }
    database_ca                 = { config_map_name = "rpa-control-database-ca" }
    migrate_url                 = { secret_name = "rpa-control-database", key = "owner-url" }
    admin_key                   = { secret_name = "rpa-control", expires = "2027-01-31T18:00:00Z" }
    service_type                = "LoadBalancer"
    load_balancer_source_ranges = ["192.0.2.0/24"]
    database_to                 = [{ cidr = "10.0.20.0/24" }]
  }
}
```

Its output `control_address` is the one address.

## 6. Admin commands

**With the console**, make the enrollment token and the client key there
([Four common jobs](rpa-control-console.md#four-common-jobs)), then go on with [the RPA Control credential](rpa-control.md#7-the-rpa-control-credential-in-n8n) and
[the Windows machine](rpa-control.md#8-install-the-windows-machine). The commands below need the admin key: without it
RPA Control refuses every admin command and every call to the admin API. A console-only install therefore has no
command line, and `control audit` (the audit backlog and the last delivery error), which the console does not show,
waits until you turn the key on; the metrics above show the backlog meanwhile. When sign-in does not work, the admin
key is also the way in. To turn it on: add `control.adminKey` (section 4), which names the key the script of section 3
made, and upgrade. Turn it off again as below.

**Without the console**, the admin commands run inside the pod, which reaches its own admin listener with its own
admin key. When that listener is on the pod's address it serves HTTPS, and the command trusts RPA Control's certificate
file alone and checks it against the first of `control.publicHosts`. Nothing outside the pod needs the key:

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
- **Turn the admin key off** when you are done: remove `control.adminKey` from the values and upgrade. The key stays in
  the Secret `rpa-control`, beside the audit key, and RPA Control takes no admin key without `control.adminKey`. To turn
  it on again with a new key, make new values as section 3 says, then add `control.adminKey` with a new `expires`.
- **The admin listener on the network.** With `networkPolicy.enabled` the admin listener (8081: admin API and
  `/metrics`) listens on the pod's address behind its own NetworkPolicy and the Service `rpa-browser-control-admin`.
  Only the pods and namespaces in `control.networkPolicy.admin.from` reach it, for example your Prometheus with
  `control.serviceMonitor.enabled`. An address range is refused. `/metrics` asks for the token of
  `control.metricsToken.existingSecret: rpa-control-metrics` (key `metrics-token`), which the ServiceMonitor sends.
  Without it `/metrics` refuses every request, and the chart refuses `control.serviceMonitor.enabled`. With
  `control.tls.mode: pod` the admin listener on the pod's address serves HTTPS with the certificate of
  `control.tls.existingSecret`. The ServiceMonitor then scrapes over HTTPS and checks the certificate against the first
  of `control.publicHosts`. For a certificate from a private CA, put the CA in a ConfigMap and name it in
  `control.serviceMonitor.caConfigMap` (`name`, and `key`, `ca.crt` by default), with the `k8s-browser` module
  `service_monitor.ca_config_map = { name = "rpa-ca" }`. The ServiceMonitor never names the
  Secret that holds the private key. With `control.tls.mode: proxy` the admin listener serves plain HTTP
  ([What crosses a network in clear](../reference/security.md#what-crosses-a-network-in-clear)). The RPA Control pods also reach each other's admin
  listener (and no other port of each other): with two replicas the one that does not lead passes admin requests on to
  the one that leads. That hop goes over the same HTTPS, checked against the same certificate, and is encrypted and
  authenticated inside it under a key the replicas share through the database, so the caller's admin key or console
  cookie and the answers do not cross the network in the clear between the replicas.
  Without `networkPolicy.enabled` it stays on the pod's loopback, plain HTTP. Never admit n8n: n8n runs user code.
- **The console for administrators**, with single sign-on: `control.console` in the values, an Ingress of yours to
  the admin Service, and your ingress controller in `control.networkPolicy.admin.from`. See
  [The RPA Control console with single sign-on](rpa-control-console.md#on-kubernetes). The console needs no admin key.

## 7. Upgrade and roll back

**Upgrade.** Set the browser's `image.tag` to the new version (and `control.image.tag` too, if you pinned it) and run
the same `helm upgrade`. The migration Job runs first, with the new image. With one replica the old pod then stops before the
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
  that). Readiness is the health command on both pods, the one that does not lead included: a readiness true only on the leader
  would leave the other never ready, and a rolling update would never complete. Both pods are endpoints of the Service.
  The migration Job runs once per install or upgrade, whatever the count.
- **The balancer in front.** Whatever carries the one address to the pods (the `LoadBalancer` Service and kube-proxy,
  your ingress, the ECS module's load balancer) must give each new connection to either replica, round robin or at
  random, with no session stickiness, and never by least connections, least outstanding requests or response time
  (ingress-nginx's `ewma`). The replica that does not lead answers at once and holds no connection, so such a balancer
  would send it every retry and the clients would never reach the leader. kube-proxy picks at random, or round robin in
  IPVS mode. Do not set an IPVS scheduler by least connections. Its health check, if it has one, opens a TCP connection
  to the service listener, which both replicas accept. A balancer that can only check over HTTP asks `GET /healthz`
  and expects `401`, which both replicas answer. TLS stays where it is: passed through and ended in RPA Control
  (`control.tls.mode: pod`), or ended at your ingress (`proxy`).
- **What clients do.** The replica that does not lead answers `503` with `Retry-After: 1` and the error `not_leader`.
  Every client sends such a request again on a new connection: a run's channel open, a machine's data channel open or
  resume and its enrollment, and n8n's HTTP requests (List Machines, the credential test, the audit events) after
  250 ms, within the time the request already has, and the machine's own connection after a short backoff of 0.5 s to
  5 s ([Reconnecting](../reference/rpa-control-protocol.md#errors)). About half of the first tries reach that replica,
  at any time and not only during a takeover, and are sent again within a fraction of a second. That is why the balancer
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
  then one pod at a time.
- **What you see on a failover.** In the logs: the new leader logs `leading` with its `epoch`; a replica that stops
  leading logs `stopped leading` with a `reason` (`released`: a planned stop; `taken`: the other took over; `fenced`: it
  could not renew in time). In the metrics: `rpa_control_leader` is 1 on the leader and 0 on the other
  ([alert](../reference/monitoring.md#rpacontrolnotoneleader)). In the audit: one event `"event": "control.failover"` per takeover,
  with the `reason` (`released`, or `expired` with `alert: true`) and the old and new holder and epoch
  ([audit events](../reference/audit-events.md)). More: [Two replicas](../../images/control/README.md#two-replicas)
  in RPA Control's README.

## 9. What is not there yet

- **More than two replicas.** `control.replicas` takes 1 or 2. One replica serves at a time, so a third would add no
  capacity, only another replica answering `503`.
- **No database in the chart.** Bring your own PostgreSQL; the chart only reaches it.
- **The console on ECS.** The `aws-ecs-control` module has no console values: turn the console on with the chart, or
  with `control.console` of the `k8s-browser` module.
- **Post-quantum key exchange required on ECS.** The `aws-ecs-control` module has no input for
  `RPA_CONTROL_TLS_POST_QUANTUM`, so it runs with `prefer`: the hybrid post-quantum group for a client that has it, a
  classical one otherwise. The chart has `control.tls.postQuantum` ([TLS in the pod](#tls-in-the-pod)). What each part
  gets, and where TLS ends at your ingress or load balancer:
  [Post-quantum cryptography](../reference/security.md#post-quantum-cryptography).

## Amazon ECS

The `aws-ecs-control` module runs RPA Control as Fargate tasks in an existing ECS cluster, next to an n8n on ECS: one
task by default, or two (`desired_count = 2`), one leading and the other standing by, which Fargate spreads over the
Availability Zones of `subnet_ids`, so give it subnets in two (**Two tasks**, below, and
[8. Two replicas](#8-two-replicas)). The migrations run in a one-off task of their own, the only one that holds the
database owner's password (**The owner's credential**, below). The tasks sit behind a
load balancer on 443 ([module README](../../deploy/terraform/modules/aws-ecs-control/README.md),
[example](../../deploy/terraform/examples/ecs-control)). The one address rule is the same; the module's
`control_address` output is that address, and its `notes` output lists what is left after `terraform apply`.

The work queues on ECS are in RPA Queue, which the `aws-ecs-queue` module runs with this module's resources, behind an
internal load balancer that only n8n reaches: [RPA Queue on Amazon ECS](rpa-queue-ecs.md).

```hcl
module "rpa_control" {
  source = "../../modules/aws-ecs-control"

  subnet_ids   = ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"] # the module takes the VPC from them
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
  Both offer post-quantum key exchange, as does the RDS database the module makes (PostgreSQL 18 by default):
  [Post-quantum key exchange](../../deploy/terraform/modules/aws-ecs-control/README.md#post-quantum-key-exchange).
- **Secrets.** Each secret is a Secrets Manager ARN; no input takes a secret value, so none is in the plan or the state.
  Make them from the files of [section 3](#3-the-secrets) before you remove those, each holding the value alone as its
  whole SecretString: `aws secretsmanager create-secret --name rpa-control-tls-chain --secret-string file://chain.pem`,
  the same for `key.pem` (`tls_key_secret_arn`), `admin-key` (`admin_key_secret_arn`), `hmac-key`
  (`audit_hmac_key_secret_arn`) and, to scrape `/metrics`, a metrics token in a secret of its own
  (`metrics_token_secret_arn`), which is the only one your scraper's role may read. Each command prints the ARN to give the module.
  On ECS the script of section 3 makes none of the last three: make them in the folder of section 2 with
  `(umask 077 && printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" > admin-key)`, the
  same with `rpa_mt_` into `metrics-token`, and `(umask 077 && openssl rand -hex 32 | tr -d '\n' > hmac-key)`.
  ECS has no secret files: a short shell at the start of the container writes each secret to a file on the task's own
  storage and removes it from the environment before RPA Control starts. That is why the module runs on Fargate only
  ([Secrets as files](../../deploy/terraform/modules/aws-ecs-control/README.md#secrets-as-files)).
- **The database.** With `rds`, the module makes an encrypted, Multi-AZ PostgreSQL and the two role passwords; you make
  the roles once ([Database roles on RDS](../../deploy/terraform/modules/aws-ecs-control/README.md#database-roles-on-rds)).
  They can only be made once the database exists, so the first apply stops at the migration by design: make the two
  roles, then apply again. Its storage starts at 20 GiB (`rds.allocated_storage`) and RDS grows it when less than 10 %
  is free, up to `rds.max_allocated_storage` (100 GiB; at least 10 % above the allocated storage; `0` turns this off),
  because a full disk stops the database. Audit events not yet delivered are what grows.
  Or, for a database you run, give `database_url_secret_arn` and `migrate_database_url_secret_arn` (secrets that hold
  the runtime and the owner URLs, with `&sslrootcert=/tmp/rpa-secrets/database_ca.pem` in place of the chart's path,
  and `database_ca_pem`) and `database_cidrs`, where the database is.
- **The owner's credential.** As on Kubernetes, only the migration holds the database owner's password. On ECS it is
  a one-off task of its own (`<name>-migrate`), which `terraform apply` runs once for each new image, before the
  service changes; its own execution role is the only one that can read the owner's secret. RPA Control's tasks and
  their execution role name only the runtime role's secret, so a task start (a deployment, a task replaced after a
  failure, each of two tasks) never reads the owner's. Running it on apply needs the AWS CLI where Terraform runs
  ([Migration step](../../deploy/terraform/modules/aws-ecs-control/README.md#migration-step)); without it, set
  `migrate_on_apply = false` and run the module's `migrate_command` before each upgrade. Without `rds` and
  `migrate_database_url_secret_arn` there is no migration task, and you run the migrations yourself before each
  upgrade.
- **Admin commands.** The task has no ECS Exec (that needs a task role, and the task has none), and its admin listener
  stays on its loopback. To run the commands, set `admin_security_group_ids` to a bastion's security group, then from your computer
  forward a port through the bastion to the task's address (`aws ecs describe-tasks`), for example with
  `aws ssm start-session --document-name AWS-StartPortForwardingSessionToRemoteHost`, and run the commands against
  the forwarded port. With TLS in the task (`load_balancer.type = "network"`, the default) the admin listener serves
  HTTPS with the task's certificate. Give the CA that issued it (or the certificate itself) and the name it carries, the
  first of `public_hosts`, since the URL names 127.0.0.1:
  `npx n8n-nodes-rpa control machines --admin-url https://127.0.0.1:8081 --ca-file control-ca.pem --tls-name rpa.example.com --admin-key-file admin-key`.
  With TLS at an application load balancer the admin listener serves plain HTTP inside the VPC:
  `npx n8n-nodes-rpa control machines --admin-key-file admin-key` (`http://127.0.0.1:8081` is the default). Keep the admin key
  in a file only you can read: unlike on Kubernetes, these commands run on your computer and need a copy, which
  `(umask 077 && aws secretsmanager get-secret-value --secret-id <its ARN> --query SecretString --output text > admin-key)` writes. Remove `admin_security_group_ids` again when you are done.
- **Audit delivery.** Set `audit_url` (the collector's `https://` address), `audit_hmac_key_secret_arn` (a secret
  holding the key of [section 3](#3-the-secrets)) and `audit_cidrs` (where the collector is: the task's only egress to
  it, on the address's port). `audit_ca_pem` holds the CA of a collector whose certificate a private CA issued, and
  `audit_authorization_secret_arn` a secret with the whole `Authorization` value of a collector that wants a token,
  written to a file like the HMAC key. Without `audit_url` the events stay in RPA Control's database.
- **Upgrade.** Change `image` to the new version and apply. The apply runs the migration task with the owner role
  first and stops there if it fails, with the service unchanged; then the service takes the new image, and with one
  task the old task stops before the new one starts, as on Kubernetes. Roll back by one
  release with the previous `image` and `allow_newer_schema = true` (`RPA_CONTROL_ALLOW_NEWER_SCHEMA`), and set it back
  to `false` when you roll forward.
- **Two tasks.** `desired_count = 2` (1 or 2; [8. Two replicas](#8-two-replicas) says what it gives and what not). A
  deployment replaces one task at a time (minimum healthy 50 %, maximum 100 %). A network load balancer checks with a
  TCP connection and spreads by connection. An application load balancer checks `GET /healthz`, expects `401`, and
  balances round robin. Both tasks pass either check. The container runs the image's health command, and ECS replaces
  a task once it has failed for a minute (six checks 10 s apart, as the chart's liveness probe). The health command
  also fails while the database is away, and RPA Control recovers by itself when it is back, so a shorter database
  failover replaces neither task. When a task stops, ECS takes it out of the target group and waits the deregistration
  delay before it stops the container. Fargate spreads the two tasks over the Availability
  Zones of `subnet_ids`: give it subnets in two zones.
  With `admin_security_group_ids` the tasks may reach each other's admin listener (8081) and no other port of each
  other, so a command sent to either task works; without it the admin listener stays on each task's loopback. The
  migration has run before the first new task starts, and a task never serves on a schema older than its build: it
  stops at start with the `behind` error instead.
