# The RPA Control console with single sign-on

RPA Control has a web console for administrators on its admin listener. People sign in with your company's identity
provider (OpenID Connect); RPA Control has no users or passwords of its own. What a person may do comes from a role
the identity provider gives them: `admin`, `operator` or `viewer`. Someone with none of the three gets "no access".

The console is off until you set four things. This page shows how, with Entra ID and with Keycloak as examples; any
provider that supports OpenID Connect with the authorization code flow works the same way.

## What the roles may do

| Role | May |
|---|---|
| `viewer` | See every page. Changes nothing. |
| `operator` | What a viewer may, and work the queues' items: retry, resolve and delete them. |
| `admin` | Everything: also approve, release and revoke machines, make and revoke enrollment tokens and client keys, and make queues. |

A person with more than one role gets the highest. The role is read when they sign in: a role you take away at the
identity provider holds until their session ends, at most 8 hours later; to end it sooner today, delete the person's
rows from the `sessions` table of RPA Control's database (`DELETE FROM sessions WHERE subject = '<their sub>'`), or
all rows to sign everyone out (an action to end a person's sessions comes with the console's pages).

## How sign-in is protected

- The authorization code flow with PKCE. RPA Control checks the state and the ID token's signature, issuer, audience,
  expiry and nonce. It calls only the addresses the provider's discovery document names, over HTTPS with the
  certificate checked; there is no way to turn the check off.
- A session is a row in RPA Control's database. The browser holds a random value in a cookie (`__Host-rpa_console`:
  HttpOnly, Secure, SameSite=Lax, this host only); the database holds only its SHA-256. Every sign-in makes a new one.
- A session ends after **30 minutes** without a request, or **8 hours** after sign-in, whichever comes first. Sign-out
  deletes it.
- Every request that changes something needs the session's CSRF token, and a request from another site is refused.
- Pages allow no script and nothing from another site, cannot be framed and are never cached.
- Sign-in, a refused sign-in (with the reason), sign-out and a refused request are [audit events](../reference/audit-events.md):
  `console.sign-in`, `console.sign-in-refused`, `console.sign-out`, `console.refused`. No event or log line holds the
  client secret, a code, a token or the session cookie.

With two replicas, a sign-in can start on one and finish on the other: nothing of it is kept in a replica's memory.
The replica that leads serves the console; the one that does not passes each console request on to it, encrypted,
and returns its answer, so the console works behind one address whichever replica a request reaches. That needs the
replicas to reach each other's admin listener (on Kubernetes the chart's network policy admits it); where they cannot,
the replica that does not lead answers 503.

A callback that fails to sign in is counted per address: after 10 in a minute, that address gets 429 for the rest of
the minute before RPA Control calls the identity provider, so nobody can make RPA Control hammer the provider's token
endpoint. Behind a proxy, set `RPA_CONTROL_TRUSTED_PROXIES` to it, or every person counts as the proxy's address.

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

The admin listener serves plain HTTP: put your TLS proxy in front of it, on the host of `RPA_CONTROL_CONSOLE_URL`,
and send it **only the path `/console` and what is below it**. Do not route `/` there: the admin API and `/metrics`
are on the same listener and do not belong on an address people browse to. Set `RPA_CONTROL_ADMIN_LISTEN` to an
address the proxy reaches (it is `127.0.0.1:8081` by default), and keep everything that is not the proxy or your
metrics scraper off that port; never n8n, which runs user code. RPA Control calls the identity provider directly over
HTTPS, with no outbound proxy, so its host or pod must be allowed to reach the provider.

Open `https://rpa-admin.example.com/console`: it sends you to the provider and back, then shows who you are signed in
as, with which role, and a **Sign out** button.

The compose stack keeps the admin listener on the container's own loopback and does not offer the console. Use the
chart, or run the image behind your own proxy.

### On Kubernetes

With the chart, set `control.console` and the NetworkPolicy values; the chart refuses to render the console without
them:

```yaml
networkPolicy:
  enabled: true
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

Then make an Ingress of your own for `rpa-admin.example.com` with the path `/console` (`pathType: Prefix`) to the
Service `<release>-control-admin`, port `admin` (8081). `rolesClaim` and `roleMap` set the two optional settings.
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
| "Too many attempts" (429) | Ten sign-ins from the address did not complete within a minute; it may try again after the minute. Behind a proxy that `RPA_CONTROL_TRUSTED_PROXIES` does not name, everyone counts as the proxy's address. |
| 503 `not_leader` | No replica leads just now (a takeover takes up to 10 seconds), or the replica that does not lead could not pass the request on to the leader: try again; if it stays, see the warning in that replica's log. |
| The provider says the redirect URI does not match | Register exactly `<RPA_CONTROL_CONSOLE_URL>/console/callback`. |
