// Policy facts about the rendered rpa-browser chart. render.sh renders each value set below, converts the output to JSON
// (a Kubernetes List per set) and runs: node assert.mjs <dir with <set>.json>. `node assert.mjs --sets` prints the sets
// (name, release, namespace) so render.sh and these checks share one table. No dependencies: node:test and node:assert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PWUSER_UID = 1001; // pwuser in mcr.microsoft.com/playwright:v1.63.0 (`id pwuser`: uid=1001 gid=1001)
// Ranges the browser may never reach: IPv4 link-local (the 169.254.169.254 metadata service of AWS, GCP, Azure and OCI,
// ECS task metadata), IPv6 link-local, AWS's IPv6 metadata (fd00:ec2::254), Alibaba's metadata, Azure's WireServer and
// GCP's IPv6 metadata. Only NodeLocal DNSCache's 169.254.20.10/32 may appear, and only in the DNS rule (port 53).
const METADATA = ['169.254.0.0/16', 'fe80::/10', 'fd00:ec2::/32', '100.100.100.200/32', '168.63.129.16/32', 'fd20:ce::254/128'];
const NODELOCAL_DNS = '169.254.20.10/32';
const FQDN_PATTERN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const GATE_PORT = 3000;
const METRICS_PORT = 9464;

const SETS = [
  {
    name: 'keda', release: 'rpa-browser', namespace: 'rpa', mode: 'keda', drainSeconds: 600, sessions: 4,
    secret: { name: 'rpa-browser-token', key: 'token' }, metricsToken: { name: 'rpa-browser-metrics', key: 'metrics-token' },
    n8nPods: { 'app.kubernetes.io/name': 'n8n', 'app.kubernetes.io/component': 'worker' },
    n8nNamespaces: { 'kubernetes.io/metadata.name': 'n8n' },
    metricsFrom: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } } }],
    networkPolicy: true, podMonitor: true, cilium: false, min: 2, max: 12, pdb: { maxUnavailable: 1 },
    exceptCIDRs: ['10.0.0.0/8', '172.16.0.0/12'], dnsIpBlocks: [NODELOCAL_DNS],
    image: 'ghcr.io/example/rpa-browser:1.63.0',
  },
  {
    name: 'hpa', release: 'browsers', namespace: 'automation', mode: 'hpa-cpu', drainSeconds: 900, sessions: 6, requirePolicy: true,
    secret: { name: 'browser-gate', key: 'gate-token' },
    n8nPods: { app: 'n8n-worker' }, n8nNamespaces: null, metricsFrom: [],
    networkPolicy: true, podMonitor: false, cilium: false, min: 2, max: 10, pdb: { maxUnavailable: 1 }, exceptCIDRs: [], dnsIpBlocks: [],
    image: 'ghcr.io/example/rpa-browser@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  },
  {
    name: 'none', release: 'rpa-browser', namespace: 'rpa-e2e', mode: 'none', replicas: 1, drainSeconds: 60, sessions: 1,
    secret: { name: 'rpa-browser-token', key: 'token' },
    networkPolicy: false, podMonitor: false, cilium: false, pdb: { maxUnavailable: 1 },
    image: 'rpa-browser:e2e',
  },
  {
    name: 'cilium', release: 'rpa-browser', namespace: 'rpa', mode: 'hpa-cpu', drainSeconds: 600, sessions: 4,
    secret: { name: 'rpa-browser-token', key: 'token' },
    n8nPods: { 'app.kubernetes.io/name': 'n8n' }, n8nNamespaces: null, metricsFrom: [],
    networkPolicy: true, podMonitor: false, cilium: true, fqdns: ['portal.example.com', '*.sap.example.com'], min: 2, max: 10, pdb: { minAvailable: 2 },
    exceptCIDRs: ['10.0.0.0/8', 'fd00::/8'], dnsIpBlocks: [],
    image: 'ghcr.io/example/rpa-browser:1.63.0@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  },
  {
    name: 'control-pod', release: 'rpa', namespace: 'rpa', mode: 'none', replicas: 2, drainSeconds: 600, sessions: 4,
    secret: { name: 'rpa-browser-token', key: 'token' },
    n8nPods: { 'app.kubernetes.io/name': 'n8n', 'app.kubernetes.io/component': 'worker' },
    n8nNamespaces: { 'kubernetes.io/metadata.name': 'n8n' }, metricsFrom: [],
    networkPolicy: true, podMonitor: false, cilium: false, pdb: { maxUnavailable: 1 }, exceptCIDRs: [], dnsIpBlocks: [],
    image: 'ghcr.io/example/rpa-browser:1.63.0',
    control: {
      replicas: 2,
      tls: 'pod', image: 'ghcr.io/example/rpa-control:0.3.0', publicHosts: 'rpa.example.com',
      databaseSecret: { name: 'rpa-control-db-app', key: 'url' }, databaseCa: { name: 'rpa-control-db-ca', key: 'ca.crt' },
      migrateSecret: { name: 'rpa-control-db-owner', key: 'url' },
      tlsSecret: 'rpa-control-tls', adminKey: { name: 'rpa-control-admin-key', key: 'admin-key', expires: '2027-01-31T00:00:00Z' },
      metricsToken: { name: 'rpa-control-metrics', key: 'metrics-token' },
      approveNewMachines: '1', serviceType: 'LoadBalancer', servicePort: 443,
      serviceFrom: [{ ipBlock: { cidr: '198.51.100.0/24' } }],
      adminFrom: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } } }],
      databaseTo: [{ ipBlock: { cidr: '10.20.0.0/24' } }],
      serviceMonitor: true, monitorCa: { name: 'rpa-control-ca', key: 'ca.crt' }, ingress: false,
      audit: {
        url: 'https://siem.example.com:8443/rpa-audit', port: 8443, secret: { name: 'rpa-control-audit', key: 'hmac-key' },
        authorization: { name: 'rpa-control-audit', key: 'authorization' },
        ca: { name: 'rpa-control-audit-ca', key: 'ca.crt' }, to: [{ ipBlock: { cidr: '192.0.2.10/32' } }],
      },
      console: {
        issuer: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0', clientId: '11111111-1111-1111-1111-111111111111',
        secret: { name: 'rpa-console-oidc', key: 'client-secret' }, url: 'https://rpa-admin.example.com', ca: { name: 'rpa-console-idp-ca', key: 'ca.crt' }, identityProviderTo: [{ ipBlock: { cidr: '203.0.113.0/24' } }],
      },
    },
  },
  {
    name: 'control-proxy', release: 'rpa-browser', namespace: 'automation', mode: 'hpa-cpu', drainSeconds: 600, sessions: 4,
    secret: { name: 'rpa-browser-token', key: 'token' },
    n8nPods: { app: 'n8n-worker' }, n8nNamespaces: null, metricsFrom: [],
    networkPolicy: true, podMonitor: false, cilium: false, min: 2, max: 10, pdb: { maxUnavailable: 1 }, exceptCIDRs: [], dnsIpBlocks: [],
    image: 'ghcr.io/example/rpa-browser:1.63.0',
    control: {
      replicas: 1,
      tls: 'proxy', image: 'ghcr.io/example/rpa-control@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      publicHosts: 'rpa.example.com,rpa.example.com:8443',
      databaseSecret: { name: 'rpa-control-db', key: 'database-url' }, databaseCa: null, migrateSecret: null,
      tlsSecret: null, adminKey: null, metricsToken: null, approveNewMachines: '0', serviceType: 'ClusterIP', servicePort: 80,
      serviceFrom: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'ingress-nginx' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'ingress-nginx' } } }],
      adminFrom: [],
      databaseTo: [{ podSelector: { matchLabels: { app: 'rpa-control-db' } } }],
      serviceMonitor: false, ingress: { host: 'rpa.example.com', className: 'nginx', tlsSecret: 'rpa-control-tls' },
      audit: null,
    },
  },
];

// The keda set again with a scrape interval of 1m30s: values/keda-window.yaml on top of values/keda.yaml. The rate window
// of the waiting term is five intervals: 75s at the default 15s, 450s here.
const KEDA = SETS.find((s) => s.name === 'keda');
KEDA.interval = '15s';
KEDA.rateWindow = '75s';
SETS.push({ ...KEDA, name: 'keda-window', values: ['keda', 'keda-window'], interval: '1m30s', rateWindow: '450s' });
// The keda set again with TLS on the gate (values/browser-tls.yaml on top of values/keda.yaml): the certificate from a
// Secret of its own, and the PodMonitor's CA from a ConfigMap.
SETS.push({
  ...KEDA, name: 'browser-tls', values: ['keda', 'browser-tls'],
  tls: { secret: 'rpa-browser-tls', certKey: 'chain.pem', keyKey: 'key.pem' }, podMonitorCa: { name: 'rpa-browser-ca', key: 'ca.pem' },
});

// The cilium set again: with networkPolicy.cilium.denyKubeAPIServer off (values/cilium-api-server-allowed.yaml),
// without names but with networkPolicy.cilium.enabled (values/cilium-no-fqdns.yaml: the policy holds the API server's
// deny alone), and with both (nothing left to deny or allow, so no Cilium policy).
const CILIUM = SETS.find((s) => s.name === 'cilium');
SETS.push({ ...CILIUM, name: 'cilium-api-server-allowed', values: ['cilium', 'cilium-api-server-allowed'], apiServerAllowed: true });
SETS.push({ ...CILIUM, name: 'cilium-no-fqdns', values: ['cilium', 'cilium-no-fqdns'], fqdns: [] });
SETS.push({ ...CILIUM, name: 'cilium-nothing', values: ['cilium', 'cilium-no-fqdns', 'cilium-api-server-allowed'], fqdns: [], cilium: false });

// The control-pod set again with control.tls.postQuantum require: values/control-pq.yaml on top of values/control-pod.yaml.
const CONTROL_POD = SETS.find((s) => s.name === 'control-pod');
SETS.push({ ...CONTROL_POD, name: 'control-pq', values: ['control-pod', 'control-pq'], control: { ...CONTROL_POD.control, postQuantum: 'require' } });

// RPA Queue (queue.enabled): alone beside the browser service (values/queue.yaml), and beside RPA Control in the same
// release (values/control-queue.yaml on top of values/control-pod.yaml), each with a database, certificate and admin key
// of its own.
SETS.push({
  ...CONTROL_POD, name: 'queue', values: ['queue'], control: undefined,
  queue: {
    replicas: 2, image: 'ghcr.io/example/rpa-queue:1.63.0', publicHosts: 'rpa-queue.rpa.svc.cluster.local',
    databaseSecret: { name: 'rpa-queue-db-app', key: 'url' }, databaseCa: { name: 'rpa-queue-db-ca', key: 'ca.crt' },
    migrateSecret: { name: 'rpa-queue-db-owner', key: 'url' },
    tlsSecret: 'rpa-queue-tls', adminKey: { name: 'rpa-queue-admin-key', key: 'admin-key', expires: '2027-01-31T00:00:00Z' },
    metricsToken: { name: 'rpa-queue-metrics', key: 'metrics-token' },
    serviceFrom: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'n8n' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'n8n', 'app.kubernetes.io/component': 'main' } } }],
    adminFrom: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'monitoring' } }, podSelector: { matchLabels: { 'app.kubernetes.io/name': 'prometheus' } } }],
    databaseTo: [{ ipBlock: { cidr: '10.20.1.0/24' } }],
    serviceMonitor: true,
    audit: {
      url: 'https://audit-receiver.siem.svc.cluster.local/rpa-audit', port: 443, secret: { name: 'rpa-queue-audit', key: 'hmac-key' },
      to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'siem' } }, podSelector: { matchLabels: { app: 'audit-receiver' } } }],
    },
  },
});
SETS.push({
  ...CONTROL_POD, name: 'control-queue', values: ['control-pod', 'control-queue'],
  queue: {
    replicas: 1, image: 'ghcr.io/example/rpa-queue:0.3.1', publicHosts: 'rpa-queue.rpa.svc.cluster.local',
    databaseSecret: { name: 'rpa-queue-db-app', key: 'url' }, databaseCa: null,
    migrateSecret: { name: 'rpa-queue-db-owner', key: 'url' },
    tlsSecret: 'rpa-queue-tls', adminKey: { name: 'rpa-queue-admin-key', key: 'admin-key', expires: '2027-01-31T00:00:00Z' },
    metricsToken: null, serviceFrom: [], adminFrom: [], databaseTo: [{ ipBlock: { cidr: '10.20.1.0/24' } }], serviceMonitor: false, audit: null,
  },
});
// The control-queue set again with RPA Queue following the pools' machines through RPA Control of the same release
// (values/queue-follow.yaml): RPA Queue's pods reach RPA Control's pods on the service listener, and RPA Control's
// service policy admits them there, after its other peers.
const CONTROL_QUEUE = SETS.find((s) => s.name === 'control-queue');
const QUEUE_POD = { podSelector: { matchLabels: { 'app.kubernetes.io/component': 'queue', 'app.kubernetes.io/instance': 'rpa', 'app.kubernetes.io/name': 'rpa-queue' } } };
SETS.push({
  ...CONTROL_QUEUE, name: 'queue-follow', values: ['control-pod', 'control-queue', 'queue-follow'],
  control: { ...CONTROL_QUEUE.control, serviceFrom: [...CONTROL_QUEUE.control.serviceFrom, QUEUE_POD] },
  queue: {
    ...CONTROL_QUEUE.queue,
    follow: { url: 'https://rpa.example.com', keySecret: { name: 'rpa-queue-control-key', key: 'client-key' }, ca: { name: 'rpa-control-ca', key: 'ca.crt' }, controlPods: true },
  },
});

if (process.argv[2] === '--sets') {
  // name, release, namespace, and the value files in order (tests/values/<file>.yaml), comma-separated.
  for (const s of SETS) console.log(`${s.name} ${s.release} ${s.namespace} ${(s.values ?? [s.name]).join(',')}`);
  process.exit(0);
}

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node assert.mjs <dir with the rendered <set>.json files> | --sets');
  process.exit(2);
}

// --- CIDR arithmetic (BigInt, IPv4 and IPv6) ---------------------------------------------------------------------------
function parseCidr(text) {
  const [addr, bitsText] = String(text).split('/');
  if (addr.includes(':')) {
    const [head, tail] = addr.includes('::') ? addr.split('::') : [addr, null];
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
    assert.equal(groups.length, 8, `bad IPv6 address ${text}`);
    const net = groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || '0', 16)), 0n);
    return { family: 6, width: 128n, net, bits: BigInt(bitsText ?? 128) };
  }
  const octets = addr.split('.').map(Number);
  assert.equal(octets.length, 4, `bad IPv4 address ${text}`);
  const net = octets.reduce((acc, o) => (acc << 8n) | BigInt(o), 0n);
  return { family: 4, width: 32n, net, bits: BigInt(bitsText ?? 32) };
}

/** True when every address of `inner` lies inside `outer`. */
function cidrContains(outer, inner) {
  const o = parseCidr(outer);
  const i = parseCidr(inner);
  if (o.family !== i.family || i.bits < o.bits) return false;
  const shift = o.width - o.bits;
  return (o.net >> shift) === (i.net >> shift);
}

// --- rendered objects --------------------------------------------------------------------------------------------------
const rendered = Object.fromEntries(SETS.map((s) => [s.name, JSON.parse(readFileSync(join(dir, `${s.name}.json`), 'utf8')).items]));
/** The app.kubernetes.io/name of an object: rpa-browser for the browser service, rpa-control for RPA Control. */
const appName = (o) => o.metadata.labels?.['app.kubernetes.io/name'];
const ofKind = (items, kind) => items.filter((o) => o.kind === kind);
const one = (items, kind) => {
  const found = ofKind(items, kind);
  assert.equal(found.length, 1, `expected exactly one ${kind}, found ${found.length}`);
  return found[0];
};
const gateContainer = (deployment) => {
  const c = deployment.spec.template.spec.containers;
  assert.equal(c.length, 1, 'the pod runs one container');
  return c[0];
};
const envOf = (container, name) => (container.env ?? []).filter((e) => e.name === name);

for (const set of SETS) {
  const all = rendered[set.name];
  // The browser service's objects; RPA Control's (control.enabled) are checked by controlChecks below.
  const items = all.filter((o) => appName(o) === 'rpa-browser');
  const t = (title, fn) => test(`[${set.name}] ${title}`, fn);

  t('every object is namespaced to the release and named after it', () => {
    for (const o of all) {
      if (o.metadata.namespace !== undefined) assert.equal(o.metadata.namespace, set.namespace, `${o.kind} namespace`);
      assert.ok(o.metadata.name.startsWith(set.release), `${o.kind} ${o.metadata.name} starts with ${set.release}`);
      assert.equal(o.metadata.labels?.['app.kubernetes.io/instance'], set.release, `${o.kind} instance label`);
      assert.ok(['rpa-browser', ...(set.control ? ['rpa-control'] : []), ...(set.queue ? ['rpa-queue'] : [])].includes(appName(o)), `${o.kind} ${o.metadata.name} name label ${appName(o)}`);
    }
    if (!set.control) assert.equal(all.filter((o) => appName(o) === 'rpa-control').length, 0, 'control.enabled false (the default) renders no RPA Control object');
    if (!set.queue) assert.equal(all.filter((o) => appName(o) === 'rpa-queue').length, 0, 'queue.enabled false (the default) renders no RPA Queue object');
    // browser_endpoint = ws://<release>.<namespace>.svc.cluster.local:3000/
    assert.equal(one(items, 'Service').metadata.name, set.release);
    assert.equal(one(items, 'Deployment').metadata.name, set.release);
  });

  t('metadata address is never allowed', () => {
    const policies = ofKind(items, 'NetworkPolicy');
    if (!set.networkPolicy) {
      assert.equal(policies.length, 0, 'networkPolicy.enabled: false renders no NetworkPolicy');
      return;
    }
    assert.equal(policies.length, 1);
    const [np] = policies;
    assert.ok(np.spec.policyTypes.includes('Egress'), 'egress is restricted (Egress in policyTypes)');
    assert.ok(np.spec.policyTypes.includes('Ingress'), 'ingress is restricted (Ingress in policyTypes)');
    for (const rule of np.spec.egress ?? []) {
      assert.ok(Array.isArray(rule.to) && rule.to.length > 0, 'no egress rule allows every destination');
      const dnsOnly = Array.isArray(rule.ports) && rule.ports.length > 0 && rule.ports.every((p) => p.port === 53);
      for (const peer of rule.to) {
        if (!peer.ipBlock) continue;
        const { cidr, except = [] } = peer.ipBlock;
        for (const meta of METADATA) {
          if (cidrContains(meta, cidr)) {
            assert.ok(dnsOnly && cidr === NODELOCAL_DNS, `${cidr} lies inside ${meta}; only ${NODELOCAL_DNS}, on port 53 only, may`);
          } else if (cidrContains(cidr, meta)) {
            assert.ok(except.some((e) => cidrContains(e, meta)), `${cidr} contains ${meta} and must except it (except: ${JSON.stringify(except)})`);
          }
        }
      }
    }
    if (set.cilium) {
      const cnp = one(items, 'CiliumNetworkPolicy');
      const deny = cnp.spec.egressDeny ?? [];
      // Cilium's deny rules win over every allow, so an FQDN that resolves into one of these ranges is still blocked.
      const denied = deny.flatMap((r) => {
        assert.equal(r.toPorts, undefined, 'the deny covers every port');
        assert.ok(!(r.toCIDRSet && r.toEntities), 'one kind of peer in each deny rule');
        return (r.toCIDRSet ?? []).map((c) => {
          assert.equal(c.except, undefined, 'nothing is cut out of a deny');
          return c.cidr;
        });
      });
      // The cluster's API server, which on AKS and GKE has an address outside the ranges above: denied as Cilium's
      // entity, on every port, unless networkPolicy.cilium.denyKubeAPIServer is off.
      assert.deepEqual(deny.flatMap((r) => r.toEntities ?? []), set.apiServerAllowed ? [] : ['kube-apiserver']);
      if (set.fqdns.length > 0) {
        for (const range of [...METADATA, ...set.exceptCIDRs]) assert.ok(denied.includes(range), `the Cilium policy denies ${range}`);
        const fqdns = cnp.spec.egress.flatMap((r) => r.toFQDNs ?? []);
        assert.deepEqual(fqdns.map((f) => f.matchName ?? f.matchPattern), set.fqdns);
        for (const f of fqdns) {
          assert.match(f.matchName ?? f.matchPattern, FQDN_PATTERN, 'no bare or top-level-domain wildcards');
          if (f.matchPattern) assert.ok(f.matchPattern.startsWith('*.') && !f.matchPattern.slice(2).includes('*'), 'one leading wildcard label at most');
        }
      } else {
        // Without names the Cilium policy allows nothing and holds the API server's deny alone: the NetworkPolicy keeps
        // every allow and every cut-out range.
        assert.equal(cnp.spec.egress, undefined, 'no Cilium allow without egress.fqdns');
        assert.deepEqual(deny, [{ toEntities: ['kube-apiserver'] }]);
      }
      for (const rule of cnp.spec.egress ?? []) {
        assert.equal(rule.toEntities, undefined, 'no Cilium egress to entities (world, all)');
        assert.equal(rule.toCIDR, undefined, 'no Cilium egress to bare CIDRs');
        assert.equal(rule.toCIDRSet, undefined, 'CIDR egress lives in the NetworkPolicy, not the Cilium policy');
        assert.ok(rule.toFQDNs || rule.toEndpoints, 'each Cilium egress rule names FQDNs or endpoints');
      }
      assert.deepEqual(cnp.spec.endpointSelector, { matchLabels: one(items, 'Deployment').spec.selector.matchLabels }, 'the browser pods alone');
    } else {
      assert.equal(ofKind(items, 'CiliumNetworkPolicy').length, 0, 'no Cilium policy without egress.fqdns or networkPolicy.cilium.enabled');
    }
  });

  if (set.networkPolicy) {
    t('every except lies inside its CIDR (Kubernetes rejects one that does not)', () => {
      const np = one(items, 'NetworkPolicy');
      for (const rule of np.spec.egress ?? []) {
        for (const peer of rule.to) {
          for (const e of peer.ipBlock?.except ?? []) {
            assert.ok(cidrContains(peer.ipBlock.cidr, e) && e !== peer.ipBlock.cidr, `${e} inside ${peer.ipBlock.cidr}`);
          }
        }
      }
    });

    t('egress is kube-dns on 53 and the allowed CIDRs on 80/443, nothing else', () => {
      const np = one(items, 'NetworkPolicy');
      const egress = np.spec.egress ?? [];
      const dns = egress.filter((r) => r.ports?.some((p) => p.port === 53));
      assert.equal(dns.length, 1, 'one DNS rule');
      assert.deepEqual(dns[0].ports.map((p) => `${p.protocol}/${p.port}`).sort(), ['TCP/53', 'UDP/53']);
      assert.deepEqual(dns[0].to, [
        { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } },
        ...set.dnsIpBlocks.map((cidr) => ({ ipBlock: { cidr } })),
      ]);
      for (const r of egress.filter((x) => x !== dns[0])) {
        assert.deepEqual(r.ports.map((p) => `${p.protocol}/${p.port}`).sort(), ['TCP/443', 'TCP/80']);
        assert.ok(r.to.every((p) => p.ipBlock && Object.keys(p).length === 1), 'web egress goes to ipBlocks only');
      }
      if (set.name === 'hpa') {
        const blocks = Object.fromEntries(egress.flatMap((r) => r.to).filter((p) => p.ipBlock).map((p) => [p.ipBlock.cidr, p.ipBlock.except]));
        assert.deepEqual(blocks, {
          '203.0.113.0/24': undefined,
          '168.63.0.0/16': ['168.63.129.16/32'],
          '100.64.0.0/10': ['100.100.100.200/32'],
          '198.51.100.7/32': undefined,
          '::/0': ['fe80::/10', 'fd00:ec2::/32', 'fd20:ce::254/128'],
          '2001:db8::/32': undefined,
          'fd00::/16': ['fd00:ec2::/32'],
        });
      }
      if (set.name === 'keda') {
        const [web] = egress.filter((x) => x !== dns[0]);
        assert.deepEqual(web.to, [{ ipBlock: { cidr: '0.0.0.0/0', except: ['169.254.0.0/16', '100.100.100.200/32', '168.63.129.16/32', '10.0.0.0/8', '172.16.0.0/12'] } }]);
      }
    });

    t('ingress on 3000 only from n8n pods', () => {
      const np = one(items, 'NetworkPolicy');
      const deployment = one(items, 'Deployment');
      assert.deepEqual(np.spec.podSelector.matchLabels, deployment.spec.selector.matchLabels, 'the policy selects the browser pods');
      const ingress = np.spec.ingress ?? [];
      for (const rule of ingress) {
        assert.ok(Array.isArray(rule.from) && rule.from.length > 0, 'no ingress rule allows every source');
        assert.ok(Array.isArray(rule.ports) && rule.ports.length > 0, 'no ingress rule allows every port');
        for (const p of rule.ports) assert.ok([GATE_PORT, METRICS_PORT].includes(p.port) && p.protocol === 'TCP', `port ${p.protocol}/${p.port}`);
        for (const peer of rule.from) assert.equal(peer.ipBlock, undefined, 'no ipBlock sources');
      }
      const gate = ingress.filter((r) => r.ports.some((p) => p.port === GATE_PORT));
      assert.equal(gate.length, 1, 'one rule for the gate port');
      assert.deepEqual(gate[0].ports, [{ port: GATE_PORT, protocol: 'TCP' }], 'the gate rule opens only 3000');
      const expectedPeer = { podSelector: { matchLabels: set.n8nPods } };
      if (set.n8nNamespaces) expectedPeer.namespaceSelector = { matchLabels: set.n8nNamespaces };
      assert.deepEqual(gate[0].from, [expectedPeer]);
      assert.ok(Object.keys(gate[0].from[0].podSelector.matchLabels).length > 0, 'the n8n pod selector is never empty');

      const metrics = ingress.filter((r) => r.ports.some((p) => p.port === METRICS_PORT));
      if (set.metricsFrom.length === 0) {
        assert.equal(metrics.length, 0, 'no metrics.from: nothing may reach 9464');
      } else {
        assert.equal(metrics.length, 1);
        assert.deepEqual(metrics[0].ports, [{ port: METRICS_PORT, protocol: 'TCP' }]);
        assert.deepEqual(metrics[0].from, set.metricsFrom);
      }
      assert.equal(ingress.length, gate.length + metrics.length, 'no other ingress rules');
    });
  }

  t('the pods prefer different nodes (a soft spread, so one node still runs them)', () => {
    const deployment = one(items, 'Deployment');
    assert.deepEqual(deployment.spec.template.spec.topologySpreadConstraints, [{
      maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway',
      labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'rpa-browser', 'app.kubernetes.io/instance': set.release } },
    }]);
  });

  t('termination grace covers the drain', () => {
    const deployment = one(items, 'Deployment');
    const pod = deployment.spec.template.spec;
    assert.equal(pod.terminationGracePeriodSeconds, set.drainSeconds + 30);
    assert.deepEqual(envOf(gateContainer(deployment), 'BROWSER_GATE_DRAIN_SECONDS'), [{ name: 'BROWSER_GATE_DRAIN_SECONDS', value: String(set.drainSeconds) }]);
    assert.equal(gateContainer(deployment).lifecycle?.preStop, undefined, 'no preStop hook eats into the drain');
    assert.equal(deployment.spec.strategy.rollingUpdate.maxUnavailable, 0, 'a rollout never drops serving capacity first');
  });

  t('exactly one scaler per mode', () => {
    const deployment = one(items, 'Deployment');
    const scaled = ofKind(items, 'ScaledObject');
    const hpas = ofKind(items, 'HorizontalPodAutoscaler');
    if (set.mode === 'none') {
      assert.equal(scaled.length + hpas.length, 0);
      assert.equal(deployment.spec.replicas, set.replicas);
      return;
    }
    assert.equal(deployment.spec.replicas, undefined, 'the autoscaler owns the replica count');
    if (set.mode === 'keda') {
      assert.equal(hpas.length, 0, 'KEDA creates its own HPA; the chart renders none');
      const so = one(items, 'ScaledObject');
      assert.deepEqual(so.spec.scaleTargetRef, { apiVersion: 'apps/v1', kind: 'Deployment', name: deployment.metadata.name });
      assert.equal(so.spec.minReplicaCount, set.min);
      assert.equal(so.spec.maxReplicaCount, set.max);
      assert.equal(so.spec.triggers.length, 1);
      const [trigger] = so.spec.triggers;
      assert.equal(trigger.type, 'prometheus');
      // Utilisation is a ratio for the whole service: "Value" scales to ceil(replicas * value / target). The default
      // "AverageValue" would divide by the replica count again and never pass two replicas.
      assert.equal(trigger.metricType, 'Value');
      assert.equal(trigger.metadata.threshold, '0.7');
      assert.equal(trigger.metadata.activationThreshold, '0');
      assert.equal(trigger.metadata.serverAddress, 'http://prometheus-operated.monitoring.svc:9090');
      // An empty result is an error that holds the replica count, never a silent 0 that scales in.
      assert.equal(trigger.metadata.ignoreNullValues, 'false');
      // Demand: (sessions in use + runs waiting) / capacity. Draining pods count neither their sessions nor their
      // capacity: they are leaving. Runs waiting are the capacity refusals per second over every pod of the release.
      const labels = `namespace="${set.namespace}",app_kubernetes_io_instance="${set.release}"`;
      const sel = `{${labels}}`;
      const serving = `(1 - rpa_browser_draining${sel})`;
      const inUse = `sum(rpa_browser_sessions_active${sel} * ${serving})`;
      const waiting = `(sum(rate(rpa_browser_refused_total{${labels},reason="capacity"}[${set.rateWindow}])) or vector(0))`;
      const capacity = `(sum(rpa_browser_sessions_capacity${sel} * ${serving}) > 0)`;
      const query = trigger.metadata.query;
      assert.equal(query, `(${inUse} + ${waiting}) / ${capacity}`);
      assert.deepEqual(trigger.authenticationRef, { name: 'keda-prometheus', kind: 'ClusterTriggerAuthentication' });
    } else {
      assert.equal(scaled.length, 0);
      const hpa = one(items, 'HorizontalPodAutoscaler');
      assert.deepEqual(hpa.spec.scaleTargetRef, { apiVersion: 'apps/v1', kind: 'Deployment', name: deployment.metadata.name });
      assert.equal(hpa.spec.minReplicas, set.min);
      assert.equal(hpa.spec.maxReplicas, set.max);
      assert.deepEqual(hpa.spec.metrics, [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }]);
      assert.ok(gateContainer(deployment).resources?.requests?.cpu, 'a CPU HPA needs a CPU request');
    }
  });

  t('the token comes only from the existing secret', () => {
    const deployment = one(items, 'Deployment');
    const c = gateContainer(deployment);
    assert.deepEqual(envOf(c, 'BROWSER_GATE_TOKEN'), [{ name: 'BROWSER_GATE_TOKEN', valueFrom: { secretKeyRef: { name: set.secret.name, key: set.secret.key } } }]);
    assert.equal(c.envFrom, undefined, 'no envFrom');
    assert.equal(ofKind(all, 'Secret').length, 0, 'the chart never creates a secret');
    const refs = JSON.stringify(items).match(/"secretKeyRef":\{[^}]*\}/g) ?? [];
    assert.equal(refs.length, 1, 'the token secret is the only secret the chart reads into the environment');
    assert.equal(deployment.spec.template.spec.automountServiceAccountToken, false, 'no Kubernetes API token in the browser pod');
    assert.equal(deployment.spec.template.spec.enableServiceLinks, false, 'no other services leak in as env');
  });

  t('the metrics port is not on the Service', () => {
    const svc = one(items, 'Service');
    assert.equal(svc.spec.type, 'ClusterIP');
    assert.deepEqual(svc.spec.ports, [{ name: 'gate', port: GATE_PORT, targetPort: 'gate', protocol: 'TCP' }]);
    assert.deepEqual(svc.spec.selector, one(items, 'Deployment').spec.selector.matchLabels);
    for (const kind of ['Ingress', 'Route', 'Gateway', 'HTTPRoute']) assert.equal(ofKind(items, kind).length, 0, `no ${kind} for the browser service`);
    const ports = gateContainer(one(items, 'Deployment')).ports;
    const metricsPort = set.metricsToken ? [{ name: 'metrics', containerPort: METRICS_PORT, protocol: 'TCP' }] : [];
    assert.deepEqual(ports, [{ name: 'gate', containerPort: GATE_PORT, protocol: 'TCP' }, ...metricsPort], 'the metrics port only with a metrics token');
  });

  t('the metrics token is a file from its own Secret, and only with it does the gate open the metrics port', () => {
    const deployment = one(items, 'Deployment');
    const pod = deployment.spec.template.spec;
    const c = gateContainer(deployment);
    const env = Object.fromEntries((c.env ?? []).map((e) => [e.name, e]));
    if (!set.metricsToken) {
      assert.equal(env.BROWSER_GATE_METRICS_PORT, undefined);
      assert.equal(env.BROWSER_GATE_METRICS_TOKEN_FILE, undefined);
      assert.ok(!pod.volumes.some((v) => v.name === 'metrics-token'));
      return;
    }
    assert.notEqual(set.metricsToken.name, set.secret.name, 'never the gate token Secret');
    assert.deepEqual(env.BROWSER_GATE_METRICS_PORT, { name: 'BROWSER_GATE_METRICS_PORT', value: String(METRICS_PORT) });
    const file = env.BROWSER_GATE_METRICS_TOKEN_FILE.value;
    assert.equal(file, '/run/secrets/rpa-browser/metrics/metrics-token');
    const mount = c.volumeMounts.find((m) => file.startsWith(`${m.mountPath}/`));
    assert.equal(mount.readOnly, true);
    const volume = pod.volumes.find((v) => v.name === mount.name);
    assert.deepEqual(volume.secret, { secretName: set.metricsToken.name, defaultMode: 0o440, items: [{ key: set.metricsToken.key, path: 'metrics-token' }] });
    assert.ok(!JSON.stringify(deployment).includes('rpa_mt_'), 'no metrics token in the manifest');
  });

  t('the gate gets its ports, session limit and probes', () => {
    const c = gateContainer(one(items, 'Deployment'));
    assert.equal(c.image, set.image);
    const env = Object.fromEntries((c.env ?? []).filter((e) => 'value' in e).map((e) => [e.name, e.value]));
    assert.equal(env.BROWSER_GATE_MAX_SESSIONS, String(set.sessions));
    assert.equal(env.BROWSER_GATE_PORT, String(GATE_PORT));
    assert.equal(env.BROWSER_GATE_REQUIRE_POLICY, set.requirePolicy ? '1' : '0', 'requirePolicy, off unless set');
    assert.equal(env.XDG_CACHE_HOME, '/tmp/.cache', 'caches go to the writable /tmp');
    assert.equal(env.XDG_CONFIG_HOME, '/tmp/.config', 'config goes to the writable /tmp');
    // Readiness runs the image's health command (the health token from the gate's file); it fails while the gate drains,
    // so the pod leaves the Service.
    assert.deepEqual(c.readinessProbe, { exec: { command: ['node', '/opt/rpa-browser/gate/healthcheck.mjs'] }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 2 });
    assert.deepEqual(c.livenessProbe.tcpSocket, { port: 'gate' });
    assert.equal(c.livenessProbe.httpGet, undefined, 'liveness is TCP: a draining gate must not be restarted');
    assert.equal(c.livenessProbe.exec, undefined, 'liveness is TCP: a draining gate must not be restarted');
  });

  t('the pod runs as pwuser with no privileges and a read-only root', () => {
    const deployment = one(items, 'Deployment');
    const pod = deployment.spec.template.spec;
    const c = gateContainer(deployment);
    assert.equal(pod.securityContext.runAsNonRoot, true);
    assert.equal(pod.securityContext.runAsUser, PWUSER_UID);
    assert.equal(pod.securityContext.runAsGroup, PWUSER_UID);
    assert.deepEqual(pod.securityContext.seccompProfile, { type: 'RuntimeDefault' });
    assert.equal(c.securityContext.allowPrivilegeEscalation, false);
    assert.equal(c.securityContext.privileged, false);
    assert.deepEqual(c.securityContext.capabilities, { drop: ['ALL'] });
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    const tmp = c.volumeMounts.find((m) => m.mountPath === '/tmp');
    assert.ok(tmp, '/tmp is mounted');
    assert.ok(pod.volumes.find((v) => v.name === tmp.name)?.emptyDir, '/tmp is an emptyDir');
    assert.equal(pod.hostNetwork, undefined);
    assert.equal(pod.hostPID, undefined);
  });

  t('the disruption budget keeps a serving pod', () => {
    const pdb = one(items, 'PodDisruptionBudget');
    // maxUnavailable 1 by default: a single pod can still be evicted, and it drains for its full grace period.
    assert.equal(pdb.spec.maxUnavailable, set.pdb.maxUnavailable);
    assert.equal(pdb.spec.minAvailable, set.pdb.minAvailable);
    assert.deepEqual(pdb.spec.selector.matchLabels, one(items, 'Deployment').spec.selector.matchLabels);
  });

  t('the PodMonitor scrapes 9464 and gives the samples the labels the KEDA query selects', () => {
    const monitors = ofKind(items, 'PodMonitor');
    if (!set.podMonitor) {
      assert.equal(monitors.length, 0);
      return;
    }
    const pm = one(items, 'PodMonitor');
    const deployment = one(items, 'Deployment');
    const podLabels = deployment.spec.template.metadata.labels;
    for (const [k, v] of Object.entries(pm.spec.selector.matchLabels)) assert.equal(podLabels[k], v, `the PodMonitor selects the pods (${k})`);
    assert.deepEqual(pm.spec.namespaceSelector, { matchNames: [set.namespace] });
    assert.equal(pm.metadata.labels.release, 'kube-prometheus-stack', 'metrics.podMonitor.labels reach the PodMonitor');
    assert.equal(pm.spec.podMetricsEndpoints.length, 1);
    const [ep] = pm.spec.podMetricsEndpoints;
    assert.equal(ep.port, 'metrics');
    assert.equal(ep.path, '/metrics');
    assert.equal(ep.interval, set.interval, 'metrics.podMonitor.interval, the interval the rate window is five of');
    assert.deepEqual(ep.authorization, { type: 'Bearer', credentials: { name: set.metricsToken.name, key: set.metricsToken.key } }, 'the scrape sends the metrics token');
    assert.ok(gateContainer(deployment).ports.some((p) => p.name === 'metrics' && p.containerPort === METRICS_PORT));

    // What each relabeling writes, as the value it takes for this pod.
    const discovered = {
      __meta_kubernetes_namespace: set.namespace,
      ...Object.fromEntries(Object.entries(podLabels).map(([k, v]) => [`__meta_kubernetes_pod_label_${k.replace(/[^a-zA-Z0-9_]/g, '_')}`, v])),
    };
    const labelValues = {};
    for (const r of ep.relabelings ?? []) {
      assert.equal(r.action, 'replace');
      assert.equal(r.sourceLabels.length, 1);
      assert.ok(r.sourceLabels[0] in discovered, `${r.sourceLabels[0]} exists for the pod`);
      labelValues[r.targetLabel] = discovered[r.sourceLabels[0]];
    }
    const query = one(items, 'ScaledObject').spec.triggers[0].metadata.query;
    const matchers = [...query.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)];
    assert.ok(matchers.length >= 10, 'every metric carries label matchers');
    // reason is the gate's own label in its exposition (rpa_browser_refused_total{reason="capacity"}), not a target label.
    const own = matchers.filter(([, label]) => label === 'reason');
    assert.deepEqual(own.map(([m]) => m), ['reason="capacity"'], 'one reason matcher: the busy refusals');
    for (const [, label, value] of matchers.filter(([, l]) => l !== 'reason')) {
      assert.equal(labelValues[label], value, `the query's ${label}="${value}" is what the PodMonitor writes for these pods`);
    }
  });

  t('with tls the gate serves TLS from its own Secret as files, and the PodMonitor scrapes over HTTPS without the key; without it nothing of TLS renders', () => {
    const deployment = one(items, 'Deployment');
    const pod = deployment.spec.template.spec;
    const c = gateContainer(deployment);
    const env = Object.fromEntries((c.env ?? []).map((e) => [e.name, e]));
    const [pm] = ofKind(items, 'PodMonitor');
    if (!set.tls) {
      assert.equal(env.BROWSER_GATE_TLS_CERT_FILE, undefined);
      assert.equal(env.BROWSER_GATE_TLS_KEY_FILE, undefined);
      assert.ok(!pod.volumes.some((v) => v.name === 'tls'), 'no tls volume');
      assert.ok(!c.volumeMounts.some((m) => m.mountPath.startsWith('/run/secrets/rpa-browser/tls')), 'no tls mount');
      if (pm) {
        assert.equal(pm.spec.podMetricsEndpoints[0].scheme, undefined, 'plain HTTP scrape');
        assert.equal(pm.spec.podMetricsEndpoints[0].tlsConfig, undefined, 'no tlsConfig');
      }
      return;
    }
    assert.notEqual(set.tls.secret, set.secret.name, 'never the gate token Secret');
    assert.notEqual(set.tls.secret, set.metricsToken?.name, 'never the metrics token Secret');
    assert.deepEqual(env.BROWSER_GATE_TLS_CERT_FILE, { name: 'BROWSER_GATE_TLS_CERT_FILE', value: '/run/secrets/rpa-browser/tls/tls.crt' });
    assert.deepEqual(env.BROWSER_GATE_TLS_KEY_FILE, { name: 'BROWSER_GATE_TLS_KEY_FILE', value: '/run/secrets/rpa-browser/tls/tls.key' });
    assert.equal(env.BROWSER_GATE_METRICS_HOST, undefined, 'the metrics port listens where the session port does');
    const mounts = c.volumeMounts.filter((m) => m.mountPath === '/run/secrets/rpa-browser/tls');
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].readOnly, true);
    const volume = pod.volumes.find((v) => v.name === mounts[0].name);
    assert.deepEqual(volume.secret, {
      secretName: set.tls.secret, defaultMode: 0o440,
      items: [{ key: set.tls.certKey, path: 'tls.crt' }, { key: set.tls.keyKey, path: 'tls.key' }],
    });
    assert.ok(!JSON.stringify(deployment).includes('PRIVATE KEY'), 'no key in the manifest');
    // The readiness probe stays the health command: it asks over HTTPS when BROWSER_GATE_TLS_CERT_FILE is set.
    assert.deepEqual(c.readinessProbe.exec, { command: ['node', '/opt/rpa-browser/gate/healthcheck.mjs'] });

    const [ep] = pm.spec.podMetricsEndpoints;
    assert.equal(ep.scheme, 'https');
    assert.deepEqual(ep.tlsConfig, {
      serverName: `${set.release}.${set.namespace}.svc.cluster.local`,
      ca: { configMap: { name: set.podMonitorCa.name, key: set.podMonitorCa.key } },
    });
    // The monitoring stack reads only the metrics token's Secret and the CA's ConfigMap: never the key's or the token's.
    const monitor = JSON.stringify(pm);
    assert.ok(!monitor.includes(`"${set.tls.secret}"`), 'the PodMonitor never names the Secret with the private key');
    assert.ok(!monitor.includes(`"${set.secret.name}"`), 'the PodMonitor never names the gate token Secret');
    assert.equal((monitor.match(/"secret"|keySecret|"cert"/g) ?? []).length, 0, 'no client certificate or Secret in tlsConfig');
  });

  t('the demand query keeps its guarantees through restarts, drains and quiet times', () => {
    if (set.mode !== 'keda') return;
    const query = one(items, 'ScaledObject').spec.triggers[0].metadata.query;
    // The numerator and denominator, split at the one top-level " / ".
    let depth = 0;
    const tops = [];
    for (let i = 0; i < query.length; i += 1) {
      if (query[i] === '(') depth += 1;
      else if (query[i] === ')') depth -= 1;
      else if (depth === 0 && query.startsWith(' / ', i)) tops.push(i);
      assert.ok(depth >= 0, 'balanced parentheses');
    }
    assert.equal(depth, 0, 'balanced parentheses');
    assert.equal(tops.length, 1, 'one division at the top: demand over capacity');
    const numerator = query.slice(0, tops[0]);
    const denominator = query.slice(tops[0] + 3);
    const counter = (text) => [...text.matchAll(/rpa_browser_refused_total\{[^}]*\}/g)].map(([m]) => m);

    // A pod restart resets its counter to 0: rate() per series reads a fall as a reset, and the sum comes after the rate
    // (a rate of a sum would read a restart as a fall). Never increase() over the window, delta() or irate().
    assert.equal(counter(query).length, 1, 'the refusal counter appears once');
    assert.match(numerator, /sum\(rate\(rpa_browser_refused_total\{[^}]*\}\[\d+s\]\)\)/, 'sum(rate(counter[window]))');
    assert.doesNotMatch(query, /\b(?:increase|delta|irate|idelta|resets)\(/);
    assert.equal(query.match(/\[(\d+s)\]/g).length, 1, 'one range, the rate window');
    assert.equal(query.match(/\[(\d+s)\]/)[1], set.rateWindow, 'five scrape intervals');

    // A draining pod: its sessions and capacity leave both sides (times 1 - draining); its refusals stay in, since each
    // ask was counted once by the pod that refused it, and a draining gate counts "draining", not "capacity".
    for (const [side, text, metric] of [['numerator', numerator, 'rpa_browser_sessions_active'], ['denominator', denominator, 'rpa_browser_sessions_capacity']]) {
      assert.match(text, new RegExp(`${metric}\\{[^}]*\\} \\* \\(1 - rpa_browser_draining\\{[^}]*\\}\\)`), `the ${side} leaves the draining pods out`);
    }
    assert.doesNotMatch(query, /rpa_browser_refused_total\{[^}]*\}\[\d+s\]\)\s*\*/, 'the refusals are not multiplied by the serving pods');
    assert.ok(!denominator.includes('rpa_browser_refused_total'), 'runs waiting add to demand, never to capacity');

    // No refusals is a rate of 0. No refusal series at all (the first scrape) must not turn the whole query into no data:
    // the waiting term alone falls back to vector(0).
    assert.equal(query.match(/\bor\b/g).length, 1, 'one fallback in the query');
    assert.match(numerator, /\(sum\(rate\([^()]*\)\) or vector\(0\)\)/, 'the waiting term falls back to 0');

    // No sessions or capacity samples stays no data (no fallback on those terms), and capacity 0 (every pod draining) is
    // filtered out: an empty result, which KEDA with ignoreNullValues false reports as an error that holds the count.
    assert.ok(!denominator.includes(' or '), 'no fallback on capacity');
    assert.match(denominator, /^\(sum\(rpa_browser_sessions_capacity\{[^}]*\} \* \(1 - rpa_browser_draining\{[^}]*\}\)\) > 0\)$/, 'capacity 0 gives no data');
    assert.match(numerator, /^\(sum\(rpa_browser_sessions_active\{[^}]*\} \* \(1 - rpa_browser_draining\{[^}]*\}\)\) \+ \(/, 'sessions in use, no fallback');
    assert.equal(one(items, 'ScaledObject').spec.triggers[0].metadata.ignoreNullValues, 'false');
  });

  if (set.control) controlChecks(set, all, t);
  if (set.queue) queueChecks(set, all, t);
}

// --- RPA Control (control.enabled) ---------------------------------------------------------------------------------------
const NODE_UID = 1000; // node in node:22-alpine, the RPA Control image's base (`id node`: uid=1000 gid=1000)
const SERVICE_PORT = 8080; // the service listener (RPA_CONTROL_SERVICE_LISTEN)
const ADMIN_PORT = 8081; // the admin listener (RPA_CONTROL_ADMIN_LISTEN)
/** A setting name that holds a secret by its look (images/control/src/config.mjs refuses it in the environment). */
const SECRET_NAME = /_(?:KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIALS?)$/;

const matches = (selector, labels) => Object.entries(selector).every(([k, v]) => labels[k] === v);

function controlChecks(set, all, t) {
  const c = set.control;
  const control = all.filter((o) => appName(o) === 'rpa-control');
  const named = (kind, name) => {
    const found = control.filter((o) => o.kind === kind && o.metadata.name === name);
    assert.equal(found.length, 1, `expected one ${kind} ${name}, found ${found.length}`);
    return found[0];
  };
  const base = `${set.release}-control`;
  const deployment = () => named('Deployment', base);
  const pod = () => deployment().spec.template.spec;
  const container = () => {
    assert.equal(pod().containers.length, 1, 'the pod runs one container');
    return pod().containers[0];
  };
  const env = (ctr) => Object.fromEntries((ctr.env ?? []).map((e) => [e.name, e]));
  const job = () => control.find((o) => o.kind === 'Job');
  /** Every file a *_FILE setting names lies in a volume mounted read-only from the Secret or ConfigMap expected. */
  const fileSource = (spec, ctr, path) => {
    const mount = ctr.volumeMounts.find((m) => path.startsWith(`${m.mountPath}/`));
    assert.ok(mount, `${path} is in a mounted volume`);
    assert.equal(mount.readOnly, true, `${mount.mountPath} is mounted read-only`);
    const volume = spec.volumes.find((v) => v.name === mount.name);
    const key = path.slice(mount.mountPath.length + 1);
    const source = volume.secret ?? volume.configMap;
    assert.ok(source, `${path} comes from a Secret or a ConfigMap`);
    const item = source.items.find((i) => i.path === key);
    assert.ok(item, `${path} is one item of its volume`);
    return { kind: volume.secret ? 'Secret' : 'ConfigMap', name: source.secretName ?? source.name, key: item.key, mode: source.defaultMode };
  };

  t(`control: ${c.replicas} replica(s); a rollout never takes every one down at once`, () => {
    const d = deployment();
    assert.equal(d.spec.replicas, c.replicas);
    if (c.replicas === 1) {
      assert.deepEqual(d.spec.strategy, { type: 'Recreate' }, 'one replica: the old pod stops before the new one starts');
      assert.equal(pod().affinity, undefined, 'one replica: no affinity of the chart');
    } else {
      assert.equal(c.replicas, 2, 'the chart allows 1 or 2');
      // One pod at a time: never both down (maxUnavailable 1 of 2) and never a third (maxSurge 0).
      assert.deepEqual(d.spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
      // Soft: the pods prefer two nodes, and a cluster of one node still runs both.
      assert.deepEqual(pod().affinity, {
        podAntiAffinity: {
          preferredDuringSchedulingIgnoredDuringExecution: [
            { weight: 100, podAffinityTerm: { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: d.spec.selector.matchLabels } } },
          ],
        },
      });
      assert.equal(env(container()).RPA_CONTROL_ADMIN_LISTEN.value, String(ADMIN_PORT), 'two replicas: the admin listener on the pod, so the other replica can pass admin requests on');
    }
    assert.equal(d.spec.template.spec.containers[0].image, c.image);
    for (const kind of ['HorizontalPodAutoscaler', 'ScaledObject']) assert.ok(!control.some((o) => o.kind === kind), `no ${kind} for RPA Control`);
  });

  t('control: the browser objects never select RPA Control pods, and RPA Control objects never select browser pods', () => {
    const controlPod = deployment().spec.template.metadata.labels;
    const browserPod = all.find((o) => o.kind === 'Deployment' && appName(o) === 'rpa-browser').spec.template.metadata.labels;
    for (const o of all.filter((x) => appName(x) === 'rpa-browser')) {
      const sel = o.spec?.selector?.matchLabels ?? o.spec?.selector ?? o.spec?.podSelector?.matchLabels;
      if (sel && typeof sel === 'object' && Object.keys(sel).length) assert.ok(!matches(sel, controlPod), `${o.kind} ${o.metadata.name} does not select RPA Control`);
    }
    for (const o of control) {
      const sel = o.spec?.selector?.matchLabels ?? (o.kind === 'Service' ? o.spec.selector : undefined) ?? o.spec?.podSelector?.matchLabels;
      if (sel && typeof sel === 'object' && Object.keys(sel).length) assert.ok(!matches(sel, browserPod), `${o.kind} ${o.metadata.name} does not select the browser`);
    }
    const migrate = job();
    if (migrate) {
      const jobPod = migrate.spec.template.metadata.labels;
      for (const kind of ['Service', 'PodDisruptionBudget']) {
        for (const o of control.filter((x) => x.kind === kind)) {
          assert.ok(!matches(o.spec.selector.matchLabels ?? o.spec.selector, jobPod), `${kind} ${o.metadata.name} does not select the migration Job`);
        }
      }
    }
  });

  t('control: every secret is a file from an existing Secret; none is a value, an env var or an object of the chart', () => {
    const ctr = container();
    const e = env(ctr);
    assert.equal(ctr.envFrom, undefined, 'no envFrom');
    for (const [name, v] of Object.entries(e)) {
      assert.equal(v.valueFrom?.secretKeyRef, undefined, `${name} is not read from a Secret into the environment`);
      assert.ok(!SECRET_NAME.test(name), `${name} looks like a secret: secrets are *_FILE settings`);
      assert.ok(!/postgres(?:ql)?:\/\//.test(v.value ?? ''), `${name} holds no database URL`);
    }
    assert.ok(!JSON.stringify(control).includes('secretKeyRef'), 'no RPA Control object reads a Secret into the environment');
    assert.equal(ofKind(control, 'Secret').length, 0, 'the chart creates no Secret');
    const db = fileSource(pod(), ctr, e.RPA_CONTROL_DATABASE_URL_FILE.value);
    assert.deepEqual(db, { kind: 'Secret', name: c.databaseSecret.name, key: c.databaseSecret.key, mode: 0o440 });
    assert.equal(e.RPA_CONTROL_DATABASE_URL, undefined, 'the URL comes from the file only');
    if (c.adminKey) {
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_ADMIN_KEY_FILE.value), { kind: 'Secret', name: c.adminKey.name, key: c.adminKey.key, mode: 0o440 });
      assert.equal(e.RPA_CONTROL_ADMIN_KEY_EXPIRES.value, c.adminKey.expires);
    } else {
      assert.equal(e.RPA_CONTROL_ADMIN_KEY_FILE, undefined, 'no admin key unless control.adminKey.existingSecret');
      assert.equal(e.RPA_CONTROL_ADMIN_KEY_EXPIRES, undefined);
    }
    // The metrics token: a file from its existing Secret, or nothing (then /metrics refuses every request).
    if (c.metricsToken) {
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_METRICS_TOKEN_FILE.value), { kind: 'Secret', ...c.metricsToken, mode: 0o440 });
    } else {
      assert.equal(e.RPA_CONTROL_METRICS_TOKEN_FILE, undefined, 'no metrics token unless control.metricsToken.existingSecret');
      assert.ok(!pod().volumes.some((v) => v.name === 'metrics-token'), 'no metrics token volume');
    }
    if (job()) assert.equal(env(job().spec.template.spec.containers[0]).RPA_CONTROL_METRICS_TOKEN_FILE, undefined, 'the migration Job has no metrics token');
    // Audit delivery: the address as given, the HMAC key and the collector's Authorization value files from their Secret,
    // the collector's CA a file from its ConfigMap. Without control.audit.url nothing of it is rendered.
    const auditSettings = ['RPA_CONTROL_AUDIT_URL', 'RPA_CONTROL_AUDIT_HMAC_KEY_FILE', 'RPA_CONTROL_AUDIT_AUTHORIZATION_FILE', 'RPA_CONTROL_AUDIT_CA_FILE'];
    if (c.audit) {
      assert.equal(e.RPA_CONTROL_AUDIT_URL.value, c.audit.url);
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_AUDIT_HMAC_KEY_FILE.value), { kind: 'Secret', ...c.audit.secret, mode: 0o440 });
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_AUDIT_AUTHORIZATION_FILE.value), { kind: 'Secret', ...c.audit.authorization, mode: 0o440 });
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_AUDIT_CA_FILE.value), { kind: 'ConfigMap', ...c.audit.ca, mode: 0o444 });
    } else {
      for (const name of auditSettings) assert.equal(e[name], undefined, `${name}: no audit delivery without control.audit.url`);
      assert.ok(!pod().volumes.some((v) => v.name.startsWith('audit')), 'no audit volume without control.audit.url');
    }
    if (job()) for (const name of auditSettings) assert.equal(env(job().spec.template.spec.containers[0])[name], undefined, `the migration Job delivers nothing: no ${name}`);
    if (c.console) {
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_OIDC_CLIENT_SECRET_FILE.value), { kind: 'Secret', name: c.console.secret.name, key: c.console.secret.key, mode: 0o440 });
      assert.equal(e.RPA_CONTROL_OIDC_ISSUER.value, c.console.issuer);
      assert.equal(e.RPA_CONTROL_OIDC_CLIENT_ID.value, c.console.clientId);
      assert.equal(e.RPA_CONTROL_CONSOLE_URL.value, c.console.url);
      if (c.console.ca) {
        assert.deepEqual(fileSource(pod(), ctr, e.RPA_CONTROL_OIDC_CA_FILE.value), { kind: 'ConfigMap', name: c.console.ca.name, key: c.console.ca.key, mode: 0o444 });
      } else {
        assert.equal(e.RPA_CONTROL_OIDC_CA_FILE, undefined, 'no CA file unless control.console.caConfigMap.name');
      }
    } else {
      for (const name of ['RPA_CONTROL_OIDC_ISSUER', 'RPA_CONTROL_OIDC_CLIENT_ID', 'RPA_CONTROL_OIDC_CLIENT_SECRET_FILE', 'RPA_CONTROL_CONSOLE_URL', 'RPA_CONTROL_OIDC_CA_FILE']) {
        assert.equal(e[name], undefined, `no console unless control.console.issuer (${name})`);
      }
    }
    // Only the migration Job reads the owner role's URL; the service never mounts it, and the Job never mounts the runtime one.
    const owner = c.migrateSecret?.name;
    if (owner) assert.ok(!JSON.stringify(deployment()).includes(owner), 'the service never mounts the owner role');
    if (job()) assert.ok(!JSON.stringify(job()).includes(`"${c.databaseSecret.name}"`), 'the migration Job never mounts the runtime role');
    assert.equal(pod().automountServiceAccountToken, false, 'no Kubernetes API token in the RPA Control pod');
    assert.equal(pod().enableServiceLinks, false, 'no other services leak in as env');
  });

  t('control: the settings for the one address, TLS and the proxy', () => {
    const e = env(container());
    assert.equal(e.RPA_CONTROL_PUBLIC_HOSTS.value, c.publicHosts);
    assert.equal(e.RPA_CONTROL_SERVICE_LISTEN.value, String(SERVICE_PORT));
    assert.equal(e.RPA_CONTROL_APPROVE_NEW_MACHINES.value, c.approveNewMachines);
    for (const [name, v] of Object.entries(e)) assert.ok(name.startsWith('RPA_CONTROL_'), `${name}: RPA Control reads only RPA_CONTROL_* settings`), assert.equal(typeof v.value, 'string');
    if (c.tls === 'pod') {
      assert.deepEqual(fileSource(pod(), container(), e.RPA_CONTROL_TLS_CERT_FILE.value), { kind: 'Secret', name: c.tlsSecret, key: 'tls.crt', mode: 0o440 });
      assert.deepEqual(fileSource(pod(), container(), e.RPA_CONTROL_TLS_KEY_FILE.value), { kind: 'Secret', name: c.tlsSecret, key: 'tls.key', mode: 0o440 });
      assert.equal(e.RPA_CONTROL_TRUSTED_PROXIES, undefined, 'no proxy is trusted when TLS ends in the pod');
      // prefer, the default, is RPA Control's own default: nothing is set for it.
      assert.equal(e.RPA_CONTROL_TLS_POST_QUANTUM?.value, c.postQuantum === 'require' ? 'require' : undefined);
    } else {
      assert.equal(e.RPA_CONTROL_TLS_POST_QUANTUM, undefined, 'TLS ends at the proxy: nothing to require');
      assert.equal(e.RPA_CONTROL_TLS_CERT_FILE, undefined);
      assert.equal(e.RPA_CONTROL_TLS_KEY_FILE, undefined);
      assert.equal(e.RPA_CONTROL_TRUSTED_PROXIES, undefined, 'no proxy is trusted unless control.trustedProxies names it');
    }
    if (c.databaseCa) {
      const ca = pod().volumes.find((v) => v.name === 'database-ca');
      assert.deepEqual([ca.configMap.name, ca.configMap.items[0].key], [c.databaseCa.name, c.databaseCa.key]);
    }
  });

  t('control: non-root, no privileges, a read-only root and /tmp as an emptyDir', () => {
    for (const spec of [pod(), ...(job() ? [job().spec.template.spec] : [])]) {
      assert.equal(spec.securityContext.runAsNonRoot, true);
      assert.equal(spec.securityContext.runAsUser, NODE_UID);
      assert.equal(spec.securityContext.runAsGroup, NODE_UID);
      assert.equal(spec.securityContext.fsGroup, NODE_UID);
      assert.deepEqual(spec.securityContext.seccompProfile, { type: 'RuntimeDefault' });
      assert.equal(spec.automountServiceAccountToken, false);
      assert.equal(spec.hostNetwork, undefined);
      for (const ctr of spec.containers) {
        assert.equal(ctr.securityContext.allowPrivilegeEscalation, false);
        assert.equal(ctr.securityContext.privileged, false);
        assert.equal(ctr.securityContext.readOnlyRootFilesystem, true);
        assert.deepEqual(ctr.securityContext.capabilities, { drop: ['ALL'] });
        const tmp = ctr.volumeMounts.find((m) => m.mountPath === '/tmp');
        assert.ok(spec.volumes.find((v) => v.name === tmp?.name)?.emptyDir, '/tmp is an emptyDir');
      }
    }
  });

  t('control: probes run the image\'s health command, in every TLS mode', () => {
    const ctr = container();
    // /healthz refuses every request without the health token the process wrote under /tmp, so the kubelet cannot ask it
    // itself: the health command in the container reads the token and asks with it, on the service listener in every
    // mode (with control.tls.postQuantum require too: the image's own Node offers the hybrid groups). 5 s for its own 4 s
    // limit and Node's start. Readiness too is /healthz, true on the replica that does not lead: a readiness true on the
    // leader only would keep the other out of a rollout's count, and a rolling update would never complete.
    const command = ['node', '/opt/rpa-control/healthcheck.mjs'];
    assert.deepEqual(ctr.readinessProbe, { exec: { command }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 2 });
    assert.deepEqual(ctr.livenessProbe, { exec: { command }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 });
    assert.ok(!JSON.stringify(deployment()).includes('httpGet'), 'no probe asks /healthz without the token');
    assert.deepEqual(ctr.ports, [{ name: 'service', containerPort: SERVICE_PORT, protocol: 'TCP' }, { name: 'admin', containerPort: ADMIN_PORT, protocol: 'TCP' }]);
  });

  t('control: two Services, the service listener for the machines and the admin listener inside the cluster', () => {
    const svc = named('Service', base);
    assert.equal(svc.spec.type, c.serviceType);
    assert.deepEqual(svc.spec.ports, [{ name: 'service', port: c.servicePort, targetPort: 'service', protocol: 'TCP' }]);
    assert.deepEqual(svc.spec.selector, deployment().spec.selector.matchLabels);
    // Every replica is an endpoint, picked per connection: sticking a client to one could hold it on the one that does
    // not lead.
    assert.equal(svc.spec.sessionAffinity, undefined, 'no session affinity');
    if (c.serviceType === 'LoadBalancer') {
      assert.equal(svc.spec.externalTrafficPolicy, 'Local', "the machines' own addresses reach the per-address limits");
      assert.deepEqual(svc.spec.loadBalancerSourceRanges, ['198.51.100.0/24']);
    }
    const admin = named('Service', `${base}-admin`);
    assert.equal(admin.spec.type, 'ClusterIP', 'the admin listener is never on a load balancer');
    assert.deepEqual(admin.spec.ports, [{ name: 'admin', port: ADMIN_PORT, targetPort: 'admin', protocol: 'TCP' }]);
    assert.equal(env(container()).RPA_CONTROL_ADMIN_LISTEN.value, String(ADMIN_PORT), 'the admin listener on the pod, behind its NetworkPolicy');
    const ingresses = ofKind(control, 'Ingress');
    if (!c.ingress) {
      assert.equal(ingresses.length, 0);
      return;
    }
    assert.equal(ingresses.length, 1);
    const [ing] = ingresses;
    assert.equal(ing.spec.ingressClassName, c.ingress.className);
    assert.deepEqual(ing.spec.tls, [{ hosts: [c.ingress.host], secretName: c.ingress.tlsSecret }]);
    assert.deepEqual(ing.spec.rules, [{ host: c.ingress.host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: base, port: { name: 'service' } } } }] } }]);
    assert.ok(!JSON.stringify(ing).includes('-admin'), 'the Ingress never reaches the admin listener');
  });

  t('control: one NetworkPolicy per listener and one between the replicas; the admin listener only from named namespaces and pods', () => {
    const policies = ofKind(control, 'NetworkPolicy');
    assert.equal(policies.length, 3);
    const podLabels = deployment().spec.template.metadata.labels;
    for (const np of policies) assert.ok(matches(np.spec.podSelector.matchLabels, podLabels), `${np.metadata.name} selects the RPA Control pod`);
    const service = named('NetworkPolicy', base);
    assert.deepEqual(service.spec.policyTypes, ['Ingress', 'Egress']);
    const n8n = { podSelector: { matchLabels: set.n8nPods }, ...(set.n8nNamespaces ? { namespaceSelector: { matchLabels: set.n8nNamespaces } } : {}) };
    // TLS in the pod: n8n's workers and the listed peers (the machines' or the load balancer's ranges). TLS at a proxy:
    // only the proxy, so the addresses it reports in X-Forwarded-For can be believed.
    assert.deepEqual(service.spec.ingress, [{ from: c.tls === 'pod' ? [n8n, ...c.serviceFrom] : c.serviceFrom, ports: [{ port: SERVICE_PORT, protocol: 'TCP' }] }]);
    const dns = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } };
    assert.deepEqual(service.spec.egress, [
      { to: [dns], ports: [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }] },
      { to: c.databaseTo, ports: [{ port: 5432, protocol: 'TCP' }] },
      ...(c.audit ? [{ to: c.audit.to, ports: [{ port: c.audit.port, protocol: 'TCP' }] }] : []),
      // The identity provider's range overlaps no metadata range here, so it renders as given, with no except.
      ...(c.console ? [{ to: c.console.identityProviderTo, ports: [{ port: 443, protocol: 'TCP' }] }] : []),
    ], 'egress: DNS, the database, with control.audit.url the collector on its port, and with the console the identity provider on 443, nothing else');
    const admin = named('NetworkPolicy', `${base}-admin`);
    assert.deepEqual(admin.spec.policyTypes, ['Ingress']);
    if (c.adminFrom.length === 0) {
      assert.deepEqual(admin.spec.ingress ?? [], [], 'nothing may reach the admin listener');
    } else {
      assert.deepEqual(admin.spec.ingress, [{ from: c.adminFrom, ports: [{ port: ADMIN_PORT, protocol: 'TCP' }] }]);
    }
    for (const rule of admin.spec.ingress ?? []) {
      for (const peer of rule.from) {
        assert.equal(peer.ipBlock, undefined, 'the admin listener admits no address range');
        for (const sel of [peer.podSelector, peer.namespaceSelector].filter(Boolean)) assert.ok(Object.keys(sel.matchLabels ?? {}).length > 0, 'no empty selector (every pod or namespace)');
      }
    }
    for (const np of policies) for (const rule of np.spec.ingress ?? []) assert.ok(rule.ports.length > 0 && rule.from.length > 0, 'no ingress rule for every port or every source');
    // The replicas reach each other's admin listener, and nothing else: the service's pods only (not the migration Job),
    // port 8081 only, both ways.
    const replicas = named('NetworkPolicy', `${base}-replicas`);
    const selector = deployment().spec.selector.matchLabels;
    assert.deepEqual(replicas.spec.podSelector.matchLabels, selector);
    assert.deepEqual(replicas.spec.policyTypes, ['Ingress', 'Egress']);
    assert.deepEqual(replicas.spec.ingress, [{ from: [{ podSelector: { matchLabels: selector } }], ports: [{ port: ADMIN_PORT, protocol: 'TCP' }] }]);
    assert.deepEqual(replicas.spec.egress, [{ to: [{ podSelector: { matchLabels: selector } }], ports: [{ port: ADMIN_PORT, protocol: 'TCP' }] }]);
    for (const job of ofKind(control, 'Job')) assert.ok(!matches(selector, job.spec.template.metadata.labels), 'the migration Job is not one of the replicas');
  });

  t('control: a disruption budget, and the ServiceMonitor on the admin listener', () => {
    const pdb = named('PodDisruptionBudget', base);
    // One pod at a time: with one replica a node drain may still move it; with two, one is always up.
    assert.equal(pdb.spec.maxUnavailable, 1);
    assert.deepEqual(pdb.spec.selector.matchLabels, deployment().spec.selector.matchLabels);
    const monitors = ofKind(control, 'ServiceMonitor');
    if (!c.serviceMonitor) {
      assert.equal(monitors.length, 0);
      return;
    }
    assert.equal(monitors.length, 1);
    const [sm] = monitors;
    assert.ok(matches(sm.spec.selector.matchLabels, named('Service', `${base}-admin`).metadata.labels), 'the ServiceMonitor selects the admin Service');
    assert.ok(!matches(sm.spec.selector.matchLabels, named('Service', base).metadata.labels), 'and not the service listener');
    assert.deepEqual(sm.spec.namespaceSelector, { matchNames: [set.namespace] });
    // TLS in the pod: the admin listener (on the pod's address) serves HTTPS with the service's certificate, and the scrape
    // checks it against the first public host and the CA of control.serviceMonitor.caConfigMap (Prometheus's own roots
    // without one). TLS at a proxy: plain HTTP, as before.
    const scheme = c.tls === 'pod' ? 'https' : 'http';
    assert.deepEqual(sm.spec.endpoints.map((e) => [e.port, e.path, e.scheme]), [['admin', '/metrics', scheme]]);
    assert.deepEqual(sm.spec.endpoints[0].tlsConfig, c.tls === 'pod'
      ? { serverName: c.publicHosts.split(',')[0].split(':')[0], ...(c.monitorCa ? { ca: { configMap: c.monitorCa } } : {}) }
      : undefined);
    // The monitoring stack never reads the Secret that holds the private key.
    if (c.tlsSecret) assert.ok(!JSON.stringify(sm).includes(`"${c.tlsSecret}"`), 'the ServiceMonitor never names the TLS Secret');
    // The scrape sends the metrics token the pod reads, from the same Secret and key; the token is in no manifest.
    assert.deepEqual(sm.spec.endpoints[0].authorization, { type: 'Bearer', credentials: c.metricsToken });
    assert.equal(sm.metadata.labels.release, 'kube-prometheus-stack');
  });

  t('control: the migration Job runs before install and upgrade with the owner role, or not at all', () => {
    const migrate = job();
    if (!c.migrateSecret) {
      assert.equal(migrate, undefined);
      return;
    }
    assert.equal(migrate.metadata.name, `${base}-migrate`);
    assert.equal(migrate.metadata.annotations['helm.sh/hook'], 'pre-install,pre-upgrade');
    assert.equal(migrate.metadata.annotations['helm.sh/hook-delete-policy'], 'before-hook-creation,hook-succeeded');
    // One run per install or upgrade, whatever control.replicas: the replicas only check the schema.
    assert.equal(migrate.spec.parallelism ?? 1, 1);
    assert.equal(migrate.spec.completions ?? 1, 1);
    const spec = migrate.spec.template.spec;
    assert.equal(spec.restartPolicy, 'Never');
    const [ctr] = spec.containers;
    assert.equal(ctr.image, c.image);
    assert.deepEqual(ctr.args, ['migrate']);
    const e = env(ctr);
    assert.deepEqual(fileSource(spec, ctr, e.RPA_CONTROL_DATABASE_URL_FILE.value), { kind: 'Secret', name: c.migrateSecret.name, key: c.migrateSecret.key, mode: 0o440 });
    assert.equal(e.RPA_CONTROL_PUBLIC_HOSTS.value, c.publicHosts, 'the migration step reads the same settings');
    for (const name of Object.keys(e)) assert.ok(!SECRET_NAME.test(name), `${name} looks like a secret`);
  });
}

// --- RPA Queue (queue.enabled) -------------------------------------------------------------------------------------------
// The same templates as RPA Control's (templates/_components.tpl), so these check what differs: RPA_QUEUE_* settings
// only, no machine setting, TLS in the pod always, a ClusterIP Service on 443, n8n's pods the only peers of the service
// listener, and no selector shared with the browser or RPA Control.
function queueChecks(set, all, t) {
  const q = set.queue;
  const queue = all.filter((o) => appName(o) === 'rpa-queue');
  const named = (kind, name) => {
    const found = queue.filter((o) => o.kind === kind && o.metadata.name === name);
    assert.equal(found.length, 1, `expected one ${kind} ${name}, found ${found.length}`);
    return found[0];
  };
  const base = `${set.release}-queue`;
  const deployment = () => named('Deployment', base);
  const pod = () => deployment().spec.template.spec;
  const container = () => {
    assert.equal(pod().containers.length, 1, 'the pod runs one container');
    return pod().containers[0];
  };
  const env = (ctr) => Object.fromEntries((ctr.env ?? []).map((e) => [e.name, e]));
  const job = () => queue.find((o) => o.kind === 'Job');
  const fileSource = (spec, ctr, path) => {
    const mount = ctr.volumeMounts.find((m) => path.startsWith(`${m.mountPath}/`));
    assert.ok(mount, `${path} is in a mounted volume`);
    assert.equal(mount.readOnly, true, `${mount.mountPath} is mounted read-only`);
    const volume = spec.volumes.find((v) => v.name === mount.name);
    const source = volume.secret ?? volume.configMap;
    const item = source.items.find((i) => i.path === path.slice(mount.mountPath.length + 1));
    assert.ok(item, `${path} is one item of its volume`);
    return { kind: volume.secret ? 'Secret' : 'ConfigMap', name: source.secretName ?? source.name, key: item.key, mode: source.defaultMode };
  };

  t(`queue: ${q.replicas} replica(s) of the rpa-queue image, its settings RPA_QUEUE_* only and no machine setting`, () => {
    const d = deployment();
    assert.equal(d.spec.replicas, q.replicas);
    assert.deepEqual(d.spec.strategy, q.replicas === 1 ? { type: 'Recreate' } : { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
    const ctr = container();
    assert.equal(ctr.name, 'rpa-queue');
    assert.equal(ctr.image, q.image);
    assert.deepEqual(ctr.args, ['serve']);
    const e = env(ctr);
    for (const [name, v] of Object.entries(e)) {
      assert.ok(name.startsWith('RPA_QUEUE_'), `${name}: RPA Queue reads only RPA_QUEUE_* settings`);
      assert.equal(typeof v.value, 'string');
      assert.equal(v.valueFrom, undefined, `${name} is a value, never read from a Secret`);
      assert.ok(!SECRET_NAME.test(name), `${name} looks like a secret: secrets are *_FILE settings`);
    }
    for (const name of ['RPA_QUEUE_APPROVE_NEW_MACHINES', 'RPA_QUEUE_REQUIRE_POLICY', 'RPA_QUEUE_TRUSTED_PROXIES']) assert.equal(e[name], undefined, `${name}: not RPA Queue's`);
    assert.equal(e.RPA_QUEUE_PUBLIC_HOSTS.value, q.publicHosts, 'the address n8n dials, by default the Service in the cluster');
    assert.equal(e.RPA_QUEUE_SERVICE_LISTEN.value, String(SERVICE_PORT));
    assert.equal(e.RPA_QUEUE_ADMIN_LISTEN.value, String(ADMIN_PORT));
    assert.ok(!JSON.stringify(queue).includes('RPA_CONTROL_'), 'no RPA Queue object names an RPA Control setting');
    assert.ok(!JSON.stringify(queue).includes('/opt/rpa-control'), "no RPA Queue object names RPA Control's folder");
    assert.equal(pod().automountServiceAccountToken, false);
    assert.equal(pod().enableServiceLinks, false);
    assert.equal(pod().securityContext.runAsUser, NODE_UID);
    assert.equal(ctr.securityContext.readOnlyRootFilesystem, true);
    for (const kind of ['HorizontalPodAutoscaler', 'ScaledObject', 'Ingress', 'CiliumNetworkPolicy']) assert.ok(!queue.some((o) => o.kind === kind), `no ${kind} for RPA Queue`);
  });

  t('queue: every secret is a file from an existing Secret, its own and never RPA Control\'s', () => {
    const ctr = container();
    const e = env(ctr);
    assert.equal(ctr.envFrom, undefined, 'no envFrom');
    assert.ok(!JSON.stringify(queue).includes('secretKeyRef'), 'no RPA Queue object reads a Secret into the environment');
    assert.equal(ofKind(queue, 'Secret').length, 0, 'the chart creates no Secret');
    assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_DATABASE_URL_FILE.value), { kind: 'Secret', ...q.databaseSecret, mode: 0o440 });
    assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_TLS_CERT_FILE.value), { kind: 'Secret', name: q.tlsSecret, key: 'tls.crt', mode: 0o440 });
    assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_TLS_KEY_FILE.value), { kind: 'Secret', name: q.tlsSecret, key: 'tls.key', mode: 0o440 });
    if (q.adminKey) {
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_ADMIN_KEY_FILE.value), { kind: 'Secret', name: q.adminKey.name, key: q.adminKey.key, mode: 0o440 });
      assert.equal(e.RPA_QUEUE_ADMIN_KEY_EXPIRES.value, q.adminKey.expires);
    }
    if (q.metricsToken) {
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_METRICS_TOKEN_FILE.value), { kind: 'Secret', ...q.metricsToken, mode: 0o440 });
    } else {
      assert.equal(e.RPA_QUEUE_METRICS_TOKEN_FILE, undefined, 'no metrics token unless queue.metricsToken.existingSecret');
    }
    if (q.audit) {
      assert.equal(e.RPA_QUEUE_AUDIT_URL.value, q.audit.url);
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_AUDIT_HMAC_KEY_FILE.value), { kind: 'Secret', ...q.audit.secret, mode: 0o440 });
    } else {
      assert.equal(e.RPA_QUEUE_AUDIT_URL, undefined);
    }
    if (q.databaseCa) {
      assert.deepEqual(fileSource(pod(), ctr, '/etc/rpa-queue/database-ca/ca.crt'), { kind: 'ConfigMap', ...q.databaseCa, mode: 0o444 });
    }
    // Following the pools' machines: off unless queue.control.url is set, and then the read-only client key a file from
    // its existing Secret, RPA Control's CA a file from its ConfigMap. Never in the migration Job.
    if (q.follow) {
      assert.equal(e.RPA_QUEUE_CONTROL_URL.value, q.follow.url);
      assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_CONTROL_KEY_FILE.value), { kind: 'Secret', ...q.follow.keySecret, mode: 0o440 });
      if (q.follow.ca) assert.deepEqual(fileSource(pod(), ctr, e.RPA_QUEUE_CONTROL_CA_FILE.value), { kind: 'ConfigMap', ...q.follow.ca, mode: 0o444 });
      assert.ok(!JSON.stringify(job()).includes('RPA_QUEUE_CONTROL_') && !JSON.stringify(job()).includes(q.follow.keySecret.name), 'the migration Job has nothing of it');
    } else {
      for (const name of ['RPA_QUEUE_CONTROL_URL', 'RPA_QUEUE_CONTROL_KEY_FILE', 'RPA_QUEUE_CONTROL_CA_FILE']) assert.equal(e[name], undefined, `${name}: off by default`);
      assert.ok(!pod().volumes.some((v) => v.name.startsWith('control-')), 'no volume of it when it is off');
    }
    if (q.migrateSecret) assert.ok(!JSON.stringify(deployment()).includes(q.migrateSecret.name), 'the service never mounts the owner role');
    if (set.control) {
      const theirs = JSON.stringify(all.filter((o) => appName(o) === 'rpa-control'));
      const mine = JSON.stringify(queue);
      for (const name of [set.control.databaseSecret.name, set.control.migrateSecret?.name, set.control.tlsSecret, set.control.adminKey?.name, set.control.metricsToken?.name].filter(Boolean)) {
        assert.ok(theirs.includes(`"${name}"`) && !mine.includes(`"${name}"`), `${name} is RPA Control's, never RPA Queue's`);
      }
    }
  });

  t('queue: probes run the image\'s health command on the service listener', () => {
    const ctr = container();
    const command = ['node', '/opt/rpa-queue/healthcheck.mjs'];
    assert.deepEqual(ctr.readinessProbe, { exec: { command }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 2 });
    assert.deepEqual(ctr.livenessProbe, { exec: { command }, initialDelaySeconds: 10, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 });
    assert.ok(!JSON.stringify(deployment()).includes('httpGet'), 'no probe asks /healthz without the token');
  });

  t('queue: a ClusterIP Service on 443 for n8n and the admin Service inside the cluster, nothing on a load balancer', () => {
    const svc = named('Service', base);
    assert.equal(svc.spec.type, 'ClusterIP');
    assert.deepEqual(svc.spec.ports, [{ name: 'service', port: 443, targetPort: 'service', protocol: 'TCP' }]);
    assert.deepEqual(svc.spec.selector, deployment().spec.selector.matchLabels);
    assert.equal(svc.spec.sessionAffinity, undefined);
    assert.equal(svc.spec.loadBalancerSourceRanges, undefined);
    const admin = named('Service', `${base}-admin`);
    assert.equal(admin.spec.type, 'ClusterIP');
    assert.deepEqual(admin.spec.ports, [{ name: 'admin', port: ADMIN_PORT, targetPort: 'admin', protocol: 'TCP' }]);
    assert.equal(q.publicHosts, `${base}.${set.namespace}.svc.cluster.local`, 'with queue.publicHosts empty, the address n8n dials is this Service');
  });

  t('queue: the browser and RPA Control objects never select RPA Queue pods, and RPA Queue objects select only its own', () => {
    const queuePod = deployment().spec.template.metadata.labels;
    const jobPod = job()?.spec.template.metadata.labels;
    const others = all.filter((o) => appName(o) !== 'rpa-queue');
    const otherPods = others.filter((o) => ['Deployment', 'Job'].includes(o.kind)).map((o) => o.spec.template.metadata.labels);
    assert.ok(otherPods.length >= 1);
    const selectorOf = (o) => o.spec?.selector?.matchLabels ?? (o.kind === 'Service' ? o.spec.selector : undefined) ?? o.spec?.podSelector?.matchLabels ?? o.spec?.endpointSelector?.matchLabels;
    for (const o of others) {
      const sel = selectorOf(o);
      if (sel && typeof sel === 'object' && Object.keys(sel).length) {
        for (const labels of [queuePod, jobPod].filter(Boolean)) assert.ok(!matches(sel, labels), `${o.kind} ${o.metadata.name} does not select RPA Queue`);
      }
    }
    for (const o of queue) {
      const sel = selectorOf(o);
      if (sel && typeof sel === 'object' && Object.keys(sel).length) {
        for (const labels of otherPods) assert.ok(!matches(sel, labels), `${o.kind} ${o.metadata.name} selects no browser or RPA Control pod`);
      }
    }
  });

  t('queue: the service listener admits n8n\'s pods only; egress is DNS, the database and the collector', () => {
    const policies = ofKind(queue, 'NetworkPolicy');
    assert.deepEqual(policies.map((p) => p.metadata.name).sort(), [base, `${base}-admin`, ...(q.follow ? [`${base}-control`] : []), `${base}-replicas`]);
    const podLabels = deployment().spec.template.metadata.labels;
    for (const np of policies) assert.ok(matches(np.spec.podSelector.matchLabels, podLabels), `${np.metadata.name} selects the RPA Queue pod`);
    const service = named('NetworkPolicy', base);
    assert.deepEqual(service.spec.policyTypes, ['Ingress', 'Egress']);
    const n8n = { podSelector: { matchLabels: set.n8nPods }, ...(set.n8nNamespaces ? { namespaceSelector: { matchLabels: set.n8nNamespaces } } : {}) };
    assert.deepEqual(service.spec.ingress, [{ from: [n8n, ...q.serviceFrom], ports: [{ port: SERVICE_PORT, protocol: 'TCP' }] }]);
    for (const peer of service.spec.ingress[0].from) {
      assert.equal(peer.ipBlock, undefined, 'no address range: n8n\'s pods by their labels only');
      assert.ok(Object.keys(peer.podSelector?.matchLabels ?? {}).length > 0, 'every peer names its pods');
    }
    const dns = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } };
    assert.deepEqual(service.spec.egress, [
      { to: [dns], ports: [{ port: 53, protocol: 'UDP' }, { port: 53, protocol: 'TCP' }] },
      { to: q.databaseTo, ports: [{ port: 5432, protocol: 'TCP' }] },
      ...(q.audit ? [{ to: q.audit.to, ports: [{ port: q.audit.port, protocol: 'TCP' }] }] : []),
    ], 'egress: DNS, the database and with queue.audit.url the collector, nothing else (no browser, no RPA Control)');
    const admin = named('NetworkPolicy', `${base}-admin`);
    assert.deepEqual(admin.spec.ingress ?? [], q.adminFrom.length ? [{ from: q.adminFrom, ports: [{ port: ADMIN_PORT, protocol: 'TCP' }] }] : []);
    const selector = deployment().spec.selector.matchLabels;
    assert.deepEqual(named('NetworkPolicy', `${base}-replicas`).spec.ingress, [{ from: [{ podSelector: { matchLabels: selector } }], ports: [{ port: ADMIN_PORT, protocol: 'TCP' }] }]);
    // The browser's and RPA Control's service listeners admit no RPA Queue pod, except, while RPA Queue follows the
    // pools' machines through RPA Control of this release, RPA Control's service listener its service pods (not the
    // migration Job) on 8080.
    const admitting = [];
    for (const np of all.filter((o) => o.kind === 'NetworkPolicy' && appName(o) !== 'rpa-queue')) {
      for (const rule of np.spec.ingress ?? []) {
        for (const peer of rule.from ?? []) {
          if (peer.podSelector && Object.keys(peer.podSelector.matchLabels ?? {}).length && matches(peer.podSelector.matchLabels, podLabels)) {
            admitting.push({ name: np.metadata.name, peer, ports: rule.ports });
          }
        }
      }
    }
    if (q.follow?.controlPods) {
      assert.deepEqual(admitting, [{ name: `${set.release}-control`, peer: { podSelector: { matchLabels: selector } }, ports: [{ port: SERVICE_PORT, protocol: 'TCP' }] }], "only RPA Control's service listener admits RPA Queue's service pods");
      const jobPod = job().spec.template.metadata.labels;
      assert.ok(!matches(admitting[0].peer.podSelector.matchLabels, jobPod), 'not the migration Job');
    } else {
      assert.deepEqual(admitting, [], 'no browser or RPA Control policy admits an RPA Queue pod by its labels');
    }
    // With queue.control.url: one more policy, egress only, for RPA Queue's service pods (not the migration Job) to RPA
    // Control's service listener and nothing else. RPA Queue's other policies are as without it.
    if (q.follow) {
      const way = named('NetworkPolicy', `${base}-control`);
      assert.deepEqual(way.spec.podSelector.matchLabels, selector);
      assert.deepEqual(way.spec.policyTypes, ['Egress']);
      assert.equal(way.spec.ingress, undefined, 'it admits nothing');
      const controlPods = { podSelector: { matchLabels: { 'app.kubernetes.io/name': 'rpa-control', 'app.kubernetes.io/instance': set.release, 'app.kubernetes.io/component': 'control' } } };
      assert.deepEqual(way.spec.egress, q.follow.controlPods
        ? [{ to: [controlPods], ports: [{ port: SERVICE_PORT, protocol: 'TCP' }] }]
        : [{ to: q.follow.to, ports: [{ port: q.follow.port, protocol: 'TCP' }] }]);
    }
  });

  t('queue: a disruption budget, the ServiceMonitor on the admin listener, and the migration Job with the owner role', () => {
    const pdb = named('PodDisruptionBudget', base);
    assert.equal(pdb.spec.maxUnavailable, 1);
    assert.deepEqual(pdb.spec.selector.matchLabels, deployment().spec.selector.matchLabels);
    const monitors = ofKind(queue, 'ServiceMonitor');
    assert.equal(monitors.length, q.serviceMonitor ? 1 : 0);
    if (q.serviceMonitor) {
      assert.ok(matches(monitors[0].spec.selector.matchLabels, named('Service', `${base}-admin`).metadata.labels), 'the ServiceMonitor selects the admin Service');
      assert.deepEqual(monitors[0].spec.endpoints.map((e) => e.authorization), [{ type: 'Bearer', credentials: q.metricsToken }], 'the scrape sends the metrics token of queue.metricsToken');
      // RPA Queue always has TLS in the pod: the scrape is HTTPS, checked against the first public host, with
      // Prometheus's own roots here (no queue.serviceMonitor.caConfigMap), and never names the TLS Secret.
      assert.deepEqual(monitors[0].spec.endpoints.map((e) => [e.scheme, e.tlsConfig]), [['https', { serverName: q.publicHosts.split(',')[0].split(':')[0] }]]);
      assert.ok(!JSON.stringify(monitors[0]).includes(`"${q.tlsSecret}"`), 'the ServiceMonitor never names the TLS Secret');
    }
    const migrate = job();
    assert.equal(migrate.metadata.name, `${base}-migrate`);
    assert.equal(migrate.metadata.annotations['helm.sh/hook'], 'pre-install,pre-upgrade');
    const spec = migrate.spec.template.spec;
    const [ctr] = spec.containers;
    assert.equal(ctr.image, q.image);
    assert.deepEqual(ctr.args, ['migrate']);
    const e = env(ctr);
    assert.deepEqual(fileSource(spec, ctr, e.RPA_QUEUE_DATABASE_URL_FILE.value), { kind: 'Secret', ...q.migrateSecret, mode: 0o440 });
    assert.equal(e.RPA_QUEUE_PUBLIC_HOSTS.value, q.publicHosts);
    assert.ok(!JSON.stringify(migrate).includes(`"${q.databaseSecret.name}"`), 'the migration Job never mounts the runtime role');
  });
}
