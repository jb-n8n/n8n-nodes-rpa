# The RPA Control console with single sign-on

**For:** the platform operator and the identity administrator. **What:** how administrators sign in to the RPA Control console with your identity provider, what each role may do and how to set it up.

RPA Control has a web console for administrators on its admin listener. People sign in with your company's identity
provider (OpenID Connect); RPA Control has no users or passwords of its own. What a person may do comes from a role
the identity provider gives them: `admin`, `operator` or `viewer`. Someone with none of the three gets "no access".

The console is off until you set four things. This page shows how, with Entra ID and with Keycloak as examples; any
provider that supports OpenID Connect with the authorization code flow works the same way.

## What the roles may do

| Role | May |
|---|---|
| `viewer` | See every page: machines, enrollment tokens, client keys, work queues and who is signed in. Changes nothing. |
| `operator` | What a viewer may, and run the fleet: approve machines that wait for approval and release machines. |
| `admin` | Everything: also revoke machines, make and end enrollment tokens, make client keys, add and end their values, end client keys, resolve a work queue item in review, make work queues and change a limit on runs at once, and end a person's console sessions. |

A person with more than one role gets the highest. The role is read when they sign in: a role you take away at the
identity provider holds until their session ends, at most 8 hours later. To end it at once, an admin opens
**Sessions** and chooses **End this person's sessions** for them: their next request goes to sign-in, where the
identity provider decides again.

## The pages

| Page | Shows | Actions |
|---|---|---|
| **Machines** | First a **Pools** table: each pool that has a machine pending or active, or a run waiting, with its active machines, how many are online and free now, how many runs wait for one of its machines (and how many of them for one named machine), and how long the longest of them has waited. A pool with runs waiting and no machine free is short of machines. Then each machine's name, pool, state (online, online and busy, offline since a time, pending approval, released, revoked), version, when it was last seen, and the run in progress (the bot's name and version as n8n declared them, and since when). | Approve (`operator`), Release (`operator`), Revoke (`admin`) |
| **Enrollment tokens** | Each token's id, pool, uses left, expiry, who made it and when, and its state. Never a token itself. | Make a token (`admin`): pool, uses and hours, within the same limits as `control token`. End a token (`admin`). |
| **Client keys** | Each key's name, id, pools, queues, who made it and when, and state, and its values (one, or two after a rotation, called old and new): each value's id, when it was made, its expiry and its open connections. Never a key itself. RPA Control does not record when a key was last used; a value's open connections say whether n8n still uses it. An audit key shows "audit events only" for its pools, and a read-only key its pools marked "read-only". | Make a key (`admin`): name, pools, queues, an optional expiry day. Tick **Read-only key** for a key that only reads the machines and the capacity of its pools (`GET /v1/machines`, `GET /v1/pools`), for a tool that powers machines on and off: give it pools and no queues (`control key create --read-only`). Add a second value to a key with one (`admin`, `control key rotate`). End this value, of a key with two (`admin`, `control key revoke --value`); the only value of a key cannot end on its own: end the key. End this key, with all its values (`admin`, `control key revoke`). |
| **Queues** | What each thing the queues feed (the browser service or a Windows pool) may run: its limit on runs at once, what may run now (for a followed pool, with its machines online, or why it cannot be followed), and the items in progress and ready across its queues. Each work queue's name, what it feeds, how many items it holds in each status (ready, deferred, in progress, in review, done, failed; each counted up to 10,000, past that "10,000+"), and how long its oldest ready item has waited since it was added. A queue's **In review** count opens its items in review: each item's id, reference, attempt, **Deferrals** (how often its workflow deferred it), why it is in review (it failed after a write may have gone out, it was deferred too often and nothing ran on its last try, or its lock ran out with no result) and since when. For an item deferred too often, the resolve page says that there is nothing to check in the target system first, and **Run it again** sets its deferrals back to 0. The page shows the latest known reason: an item whose lock ran out and whose run then reported a failure after a write shows the second, while the audit trail keeps the one `queue.item.review` event of when it went in. Never an item's payload, result or error text, to any role (the admin API, with the admin key, reads them: its item route all three, its list of a queue's items the error text. A client key of the queue reads one item's result and error text, and its payload with `payload=true`), and never its lock token. A reference and a queue name are shown to every role and written to audit events, so a reference must not be a secret or personal data ([Adding items](../reference/rpa-control-protocol.md#adding-items)). | Resolve an item in review (`admin`): run it again, mark it done or mark it failed, on a page that says what each choice does and warns that running it again may repeat a write. The admin API's resolve, with the audit event `queue.item.resolve` naming the person and `reason: "console"`. Make a queue (`admin`): name, what it feeds, and the runs at once when nothing feeds that yet. Change a limit on runs at once (`admin`), with the audit event `queue.feeds.limit`. |
| **Sessions** | Who is signed in: name, the identity provider's subject, role, when they signed in, when they last made a request. | End this person's sessions (`admin`) |

RPA Queue, the image that holds the work queues, has the same console with no Machines and no Enrollment tokens page,
and its Client keys page makes keys for queues, or audit keys, only
([Machine side off](../../images/control/README.md#machine-side-off)). Its settings are those below with the prefix
`RPA_QUEUE_` (`RPA_QUEUE_OIDC_ISSUER` and so on). Give it its own console address and its own application at the
provider, with that address's redirect URI, so that a role in one console grants nothing in the other.

RPA Control has no work queues: its console has no Queues page and no link to one, and its Client keys page has no
Queues field or column ([Two images](../../images/control/README.md#two-images)).

Every list shows at most 100 rows a page, with the number of rows in its heading, a search by the start of the name
(of the pool, on Enrollment tokens) and, but on Queues, a filter by state (by role, on Sessions). The Pools table shows
the first 100 pools by name and says how many there are; `control pools` lists them all. Each action is the same one the
admin API and the `control` command line carry out, with the same checks and the same
[audit event](../reference/audit-events.md); through the console, the event names the person (`actor`
`user:<subject>`, `user`) and says `via: "console"`.

Revoking a machine, releasing it, ending a client key or one of its values, resolving a queue item and ending a person's sessions first show a
page that says exactly what will happen (for example, how many connections a client key or value has now and that
they are closed), with the button to do it and a link to cancel.

**A new token, key or value is shown once**, on the page that answers the button, and never again: RPA Control keeps
only its hash. It is not in the address bar, a cookie, a log line or an audit event. Each form to make one carries a
form id that RPA Control marks used in the same database transaction that makes it; sending the same form again
(reloading that page, the back button, a second click) makes nothing and shows nothing, and says so. If you did not
copy it, end it and make a new one.

### Four common jobs

| Job | Clicks |
|---|---|
| Approve a machine that waits for approval | The console's first page says how many wait, as a link to them (or **Machines**, filter **Pending approval**), then **Approve** on its row: 2 clicks. |
| Make an enrollment token | **Enrollment tokens**, fill in pool, uses and hours, then **Make token**: 2 clicks. Copy the token from the page that follows. |
| Revoke a client key | **Client keys**, **End this key** on its row, then **End** on the page that says what happens: 3 clicks. |
| Resolve an item in review | **Queues**, the queue's **In review** count, **Resolve** on the item's row, then **Run it again**, **Mark it done** or **Mark it failed**: 4 clicks. |

To move n8n to a new value of its client key with no downtime: **Add a second value** on the key's row, then **Add a
second value** (3 clicks, with an optional expiry: left empty, the new value keeps the key's expiry); put the value
shown into n8n's RPA Control credential; when the list shows no open connection for the old value, **End this value**
on it and confirm (2 more clicks).

## How sign-in is protected

- The authorization code flow with PKCE. RPA Control checks the state and the ID token's signature, issuer, audience,
  expiry and nonce. It calls only the addresses the provider's discovery document names, over HTTPS with the
  certificate checked; there is no way to turn the check off.
- A session is a row in RPA Control's database. The browser holds a random value in a cookie (`__Host-rpa_console`:
  HttpOnly, Secure, SameSite=Lax, this host only); the database holds only its SHA-256. Every sign-in makes a new one.
- A session ends after **30 minutes** without a request, or **8 hours** after sign-in, whichever comes first. Sign-out
  deletes it.
- Every request that changes something needs the session's CSRF token, and a request from another site is refused,
  as is one whose `Origin` is `null` (it does not say where the request came from). The pages send
  `Referrer-Policy: same-origin`, so the browser sends their own origin with a form; a proxy in front that replaces it
  with `no-referrer` makes every button fail with "This request did not come from a console page".
- Pages allow no script and nothing from another site, cannot be framed and are never cached.
- Sign-in, a refused sign-in (with the reason), sign-out, a refused request and ending a person's sessions are
  [audit events](../reference/audit-events.md): `console.sign-in`, `console.sign-in-refused`, `console.sign-out`,
  `console.refused`, `console.sessions-end`. No event or log line holds the client secret, a code, a token, a client
  key or the session cookie.
- A page reads; only a button changes something (a POST with the CSRF token). The role is checked on every request,
  not only by hiding buttons.

With two replicas, a sign-in can start on one and finish on the other: nothing of it is kept in a replica's memory.
The replica that leads serves the console; the one that does not passes each console request on to it, encrypted,
and returns its answer, so the console works behind one address whichever replica a request reaches. That needs the
replicas to reach each other's admin listener (on Kubernetes the chart's network policy admits it); where they cannot,
the replica that does not lead answers 503.

The start of a sign-in (`/console/login`) and the callback (`/console/callback`) are the only two console routes
that answer without a credential: they are the sign-in itself. What protects them:

- The sign-in cookie that `/console/login` sets. The state, the nonce and the PKCE verifier of the sign-in are derived
  from it, so the callback completes only the sign-in that this browser started, within 10 minutes, and only with a
  code and an ID token the provider issued for it.
- A limit per address. A start is counted, and taken back off the count when its sign-in completes: after 30 in a
  minute that did not end in a sign-in, that address gets 429 for the rest of the minute before RPA Control reads the
  provider's configuration. A callback that fails to sign in is counted: after 10 in a minute, that address gets 429
  for the rest of the minute before RPA Control calls the identity provider, so the provider's token endpoint is not
  called for it. A sign-in that completes never adds to either count. Whoever is shown the 429 page ("Too many
  attempts") at that address waits for the minute to end, then signs in again; a session that exists already is not
  affected.

Behind a load balancer or proxy, set `RPA_CONTROL_TRUSTED_PROXIES` to its addresses, so that the limit counts each
person's own address; without it, everyone counts as the proxy's address
([RPA Control settings](../../images/control/README.md#settings)).

## The settings

| Setting | What | |
|---|---|---|
| `RPA_CONTROL_OIDC_ISSUER` | The provider's issuer, exactly as its discovery document writes `issuer`. | required |
| `RPA_CONTROL_OIDC_CLIENT_ID` | The client (application) id you register below. | required |
| `RPA_CONTROL_OIDC_CLIENT_SECRET_FILE` | A file holding the client secret. Only from a file: RPA Control refuses the secret in its environment. | required |
| `RPA_CONTROL_CONSOLE_URL` | The address admins open, `https://host[:port]` with no path, such as `https://rpa-admin.example.com`. | required |
| `RPA_CONTROL_OIDC_ROLES_CLAIM` | The ID token claim with the roles. | `roles` |
| `RPA_CONTROL_OIDC_ROLE_MAP` | Which claim values give which role, as `admin=<value>,operator=<value>,viewer=<value>` (a role may be named more than once). | the values `admin`, `operator`, `viewer` |
| `RPA_CONTROL_OIDC_CA_FILE` | PEM CA certificates for a provider whose certificate a private CA issued. | none |

The **redirect URI** to register at the provider is `<RPA_CONTROL_CONSOLE_URL>/console/callback`, for example
`https://rpa-admin.example.com/console/callback`. Without the issuer the console is off and every `/console` path
answers 404; set one of the others without it and RPA Control refuses to start, naming the setting.

## Entra ID

1. In the Microsoft Entra admin center, **App registrations > New registration**. Name it (for example "RPA Control
   console"), choose "Accounts in this organizational directory only", and add the redirect URI with the platform
   **Web**: `https://rpa-admin.example.com/console/callback`. Register.
2. On its **Overview**, copy the **Application (client) ID** (`RPA_CONTROL_OIDC_CLIENT_ID`) and the **Directory
   (tenant) ID**. The issuer is `https://login.microsoftonline.com/<tenant id>/v2.0`.
3. **Certificates & secrets > New client secret**. Copy its **Value** into a file that only RPA Control can read
   (`RPA_CONTROL_OIDC_CLIENT_SECRET_FILE`). Note its expiry: put a new secret in the file and restart RPA Control
   before it passes.
4. **App roles > Create app role**, three times: allowed member types "Users/Groups", values `admin`, `operator` and
   `viewer` (the display names are yours).
5. In **Enterprise applications**, open the same application. Under **Properties** set **Assignment required** to
   Yes, so that only people you assign can sign in at all. Under **Users and groups > Add user/group**, assign people
   or groups to the three roles. (Assigning groups needs Entra ID P1 or P2.)

The app roles arrive in the ID token's `roles` claim, which is RPA Control's default: nothing else to set.

**A groups claim instead of app roles.** Under **Token configuration > Add groups claim**, pick the group types and
"Group ID" for the ID token. Then set `RPA_CONTROL_OIDC_ROLES_CLAIM=groups` and map the groups' object ids:
`RPA_CONTROL_OIDC_ROLE_MAP=admin=<object id>,operator=<object id>,viewer=<object id>`. **Entra ID leaves the groups
claim out of the token for a user in more than 200 groups** and sends a reference to Microsoft Graph instead
("overage"). RPA Control does not follow it: such a user gets "no access", and the refusal's reason is
`claim_overage`. Prefer app roles, or choose "Groups assigned to the application" in the groups claim, so that only
the groups you assign to the application count.

## Keycloak

1. In your realm, **Clients > Create client**: type OpenID Connect, Client ID `rpa-console`. Turn **Client
   authentication** on, keep **Standard flow** on, turn **Direct access grants** off. Valid redirect URIs:
   `https://rpa-admin.example.com/console/callback`. Save.
2. Under the client's **Advanced** tab, set **Proof Key for Code Exchange Code Challenge Method** to `S256`.
3. **Credentials** tab: copy the **Client secret** into the file for `RPA_CONTROL_OIDC_CLIENT_SECRET_FILE`.
4. **Roles** tab of the client: create the roles `admin`, `operator` and `viewer`.
5. **Client scopes** tab > `rpa-console-dedicated` > **Configure a new mapper** > **User Client Role**: Client ID
   `rpa-console`, Token Claim Name `roles`, Multivalued on, Add to ID token on. Keycloak puts client roles elsewhere
   by default; this mapper puts them where RPA Control reads them.
6. **Users > (a user) > Role mapping > Assign role**, filter by clients, and give each person one of the three roles
   (or give them to a group and put people in it).

The issuer is `https://<keycloak host>/realms/<realm>`.

## Reach the console

Put your TLS proxy in front of the admin listener, on the host of `RPA_CONTROL_CONSOLE_URL`, and send it **only the
path `/console` and what is below it**. Do not route `/` there: the admin API and `/metrics`
are on the same listener. Each asks for a credential of its own, and neither belongs on an address people browse to. Set `RPA_CONTROL_ADMIN_LISTEN` to an
address the proxy reaches (it is `127.0.0.1:8081` by default), and keep everything that is not the proxy or your
metrics scraper off that port; never n8n, which runs user code. RPA Control calls the identity provider directly over
HTTPS, with no outbound proxy, so its host or pod must be allowed to reach the provider.

On an address other than the loopback, the admin listener serves HTTPS whenever RPA Control has its certificate
(`RPA_CONTROL_TLS_CERT_FILE` and `RPA_CONTROL_TLS_KEY_FILE`). The proxy then connects to it over HTTPS. It trusts that
certificate, or the CA that issued it, and checks it against the first host of `RPA_CONTROL_PUBLIC_HOSTS`, which is
the name the certificate carries. Without a certificate in RPA Control the admin listener serves plain HTTP.

Open `https://rpa-admin.example.com/console`: it sends you to the provider and back, then shows who you are signed in
as, with which role, the pages and a **Sign out** button; when machines wait for approval, a line says how many,
as a link to them.

The compose stack keeps the admin listener on the container's own loopback and does not offer the console. Use the
chart, or run the image behind your own proxy.

### On Kubernetes

With the chart, set `control.console` and `control.networkPolicy.admin.from`; the chart refuses to render the console
without them, or with `networkPolicy.enabled` (on by default) turned off. The console needs no admin key:

```yaml
control:
  console:
    issuer: https://login.microsoftonline.com/<tenant id>/v2.0
    clientId: <application (client) id>
    clientSecret:
      existingSecret: rpa-console-oidc     # kubectl -n rpa create secret generic rpa-console-oidc --from-file=client-secret=./client-secret
    url: https://rpa-admin.example.com
    identityProviderTo:                    # egress to the provider on 443
      - ipBlock:
          cidr: 0.0.0.0/0
  networkPolicy:
    admin:
      from:                                # your ingress controller's pods
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: ingress-nginx
          podSelector:
            matchLabels:
              app.kubernetes.io/name: ingress-nginx
```

`0.0.0.0/0` in `identityProviderTo` reaches public addresses only: the chart cuts the private, link-local and metadata
ranges out of it. For an identity provider inside your network, give its own range. With Terraform, the `k8s-browser`
module takes these as its `control.console` input, in its own names (`client_id`, `client_secret.secret_name`,
`roles_claim`, `role_map`, `ca.config_map_name`, and `identity_provider_to` with `cidr`, `pod_selector` or
`namespace_selector`); see [its README](../../deploy/terraform/modules/k8s-browser/README.md#rpa-control).

Then make an Ingress of your own for `rpa-admin.example.com` with the path `/console` (`pathType: Prefix`) to the
Service `<release>-control-admin`, port `admin` (8081). `rolesClaim` and `roleMap` set the two optional settings.

With `control.tls.mode: pod` (the default) the admin listener serves HTTPS with the certificate of
`control.tls.existingSecret`, so the Ingress speaks HTTPS to it. For ingress-nginx, put the CA that issued that
certificate, or the certificate itself, in a Secret of its own with the key `ca.crt` and nothing else. Never name the
TLS Secret of RPA Control here: it holds the private key. Then name the first of `control.publicHosts` as the name to
check:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: rpa-console
  namespace: rpa
  annotations:
    nginx.ingress.kubernetes.io/backend-protocol: "HTTPS"
    # kubectl -n rpa create secret generic rpa-control-admin-ca --from-file=ca.crt=./control-ca.pem
    nginx.ingress.kubernetes.io/proxy-ssl-secret: "rpa/rpa-control-admin-ca"
    nginx.ingress.kubernetes.io/proxy-ssl-verify: "on"
    nginx.ingress.kubernetes.io/proxy-ssl-name: "rpa.example.com"   # the first of control.publicHosts
    nginx.ingress.kubernetes.io/proxy-ssl-server-name: "on"
spec:
  ingressClassName: nginx
  tls:
    - hosts: [rpa-admin.example.com]
      secretName: rpa-admin-tls
  rules:
    - host: rpa-admin.example.com
      http:
        paths:
          - path: /console
            pathType: Prefix
            backend:
              service:
                name: rpa-control-admin   # <release>-control-admin
                port:
                  name: admin
```

With `control.tls.mode: proxy` the admin listener serves plain HTTP: leave out the four `proxy-ssl` annotations and
`backend-protocol`.
For a provider whose certificate a private CA issued (AD FS, PingFederate, a Keycloak in the cluster), put the CA
certificates in a ConfigMap and name it in `caConfigMap` (`name`, and `key`, `ca.crt` by default); the chart mounts it
read-only and sets `RPA_CONTROL_OIDC_CA_FILE`:

```yaml
control:
  console:
    caConfigMap:
      name: rpa-console-idp-ca   # kubectl -n rpa create configmap rpa-console-idp-ca --from-file=ca.crt=./idp-ca.pem
```

## When sign-in does not work

| What you see | Why |
|---|---|
| "No access" | The ID token's roles claim gave none of `admin`, `operator`, `viewer`: assign a role, or check `RPA_CONTROL_OIDC_ROLES_CLAIM` and `RPA_CONTROL_OIDC_ROLE_MAP`. The audit event says `no_role`, or `claim_overage` for a groups claim the provider left out. |
| "Sign-in is not available" | RPA Control cannot reach the provider, or its discovery document does not fit: the issuer differs from `RPA_CONTROL_OIDC_ISSUER` by as much as a trailing slash, an address is not HTTPS, or the certificate does not chain to a public CA or `RPA_CONTROL_OIDC_CA_FILE`. The log line says which, by a code. |
| "Sign-in did not complete" | It took more than 10 minutes, was started in another browser, or the provider refused it (a wrong client secret or redirect URI: the log line, and the counted audit event's `errors`, name the provider's error code). Check that the clock of the RPA Control host is right: ID tokens are checked for expiry. |
| "Too many attempts" (429) | Ten sign-ins from the address did not complete within a minute, or 30 were started that did not end in a sign-in; it may try again after the minute. Behind a proxy that `RPA_CONTROL_TRUSTED_PROXIES` does not name, everyone counts as the proxy's address. |
| 503 `not_leader` | No replica leads just now (a takeover takes up to 10 seconds), the replica that answered cannot reach its database, or the replica that does not lead could not pass the request on to the leader: try again; if it stays, the warning in that replica's log says which. |
| The provider says the redirect URI does not match | Register exactly `<RPA_CONTROL_CONSOLE_URL>/console/callback`. |
