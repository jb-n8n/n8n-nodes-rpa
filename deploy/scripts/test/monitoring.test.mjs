// deploy/monitoring: the alert rules and the dashboard name only metrics the three services expose, with the labels they
// write, and the monitoring page documents each metric and each alert. The metric names come from the services' own
// sources (the gate's exposition text; RPA Control's HELP table less the work queues' series, QUEUE_SERIES; for RPA
// Queue the same table with its prefix from role.mjs, less the machine side, and its FEEDS_HELP table), so a metric
// renamed there fails here.
// promtool check rules and promtool test rules (the deploy job of ci.yml) check the rules as Prometheus reads them.
// Run with: node --test "deploy/scripts/test/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

const gate = read('images/browser/gate/gate.mjs');
const control = read('images/control/src/metrics.mjs');
const role = read('images/control/src/role.mjs');

/** name -> 'gauge' | 'counter', for the three services. */
const METRICS = new Map();
for (const m of gate.matchAll(/'# TYPE (rpa_browser_[a-z0-9_]+) (gauge|counter)'/g)) METRICS.set(m[1], m[2]);
const help = /const HELP = \{([\s\S]*?)\n\};/.exec(control)?.[1] ?? '';
const counters = (/const COUNTERS = new Set\(\[([^\]]*)\]\)/.exec(control)?.[1] ?? '').match(/rpa_control_[a-z0-9_]+/g) ?? [];
const written = [...help.matchAll(/^\s+(rpa_control_[a-z0-9_]+):/gm)].map((m) => m[1]);
for (const name of written) METRICS.set(name, counters.includes(name) ? 'counter' : 'gauge');
// RPA Queue: its prefix (role.mjs), named as metricName names it (a part that starts with the prefix's own word does
// not repeat it), without the machine side's series (MACHINE_SOURCES and what is read only with db.machines), with its
// series per thing its queues feed (FEEDS_HELP).
const QUEUE_PREFIX = /\bqueue: Object\.freeze\(\{[^}]*?metricsPrefix: '(rpa_[a-z]+_)'/.exec(role)?.[1] ?? '';
const queueName = (part) => {
  const word = QUEUE_PREFIX.replace(/^rpa_|_$/g, '');
  return `${QUEUE_PREFIX}${part.startsWith(`${word}_`) ? part.slice(word.length + 1) : part}`;
};
const machineKeys = (/const MACHINE_SOURCES = new Set\(\[([^\]]*)\]\)/.exec(control)?.[1] ?? '').match(/[A-Za-z]+/g) ?? [];
const sources = /const SOURCES = \{([\s\S]*?)\n\};/.exec(control)?.[1] ?? '';
const MACHINE_SIDE = new Set([
  ...[...sources.matchAll(/^\s+([A-Za-z]+): '(rpa_control_[a-z0-9_]+)'/gm)].filter((m) => machineKeys.includes(m[1])).map((m) => m[2]),
  ...((/if \(db\.machines\) \{([\s\S]*?)\n {8}\}/.exec(control)?.[1] ?? '').match(/rpa_control_[a-z0-9_]+/g) ?? []),
]);
for (const name of written.filter((n) => !MACHINE_SIDE.has(n))) METRICS.set(queueName(name.slice('rpa_control_'.length)), METRICS.get(name));
const feedsHelp = /const FEEDS_HELP = \{([\s\S]*?)\n\};/.exec(control)?.[1] ?? '';
for (const m of feedsHelp.matchAll(/^\s+([a-z0-9_]+):/gm)) METRICS.set(queueName(m[1]), 'gauge');
// And its series per queue (QUEUE_HELP).
const queueHelp = /const QUEUE_HELP = \{([\s\S]*?)\n\};/.exec(control)?.[1] ?? '';
for (const m of queueHelp.matchAll(/^\s+([a-z0-9_]+):/gm)) METRICS.set(queueName(m[1]), 'gauge');
// RPA Control has no work queues: the queue items are RPA Queue's series alone.
const QUEUE_SERIES = /const QUEUE_SERIES = '(rpa_control_[a-z0-9_]+)'/.exec(control)?.[1] ?? '';
METRICS.delete(QUEUE_SERIES);
/** The metric prefix of each alert group's service. */
const GROUP_PREFIX = { 'rpa-browser': 'rpa_browser_', 'rpa-control': 'rpa_control_', 'rpa-queue': QUEUE_PREFIX };
const REASONS = (/const REFUSAL_REASONS = Object\.freeze\(\[([^\]]*)\]\)/.exec(gate)?.[1] ?? '').match(/[a-z_]+/g) ?? [];
/** The labels the services write, and the two the scrape writes (the chart's monitors, or a scrape config's job). */
const LABELS = new Set(['namespace', 'job', ...[...gate.matchAll(/\{([a-z_]+)="/g), ...control.matchAll(/[{,]([a-z_]+)="/g)].map((m) => m[1])]);
const WORDS = new Set(['sum', 'min', 'max', 'count', 'by', 'rate', 'increase', 'delta', 'absent', 'or', 'and', 'unless', 'max_over_time']);

test('the sources still expose the metrics this test reads', () => {
  assert.ok([...METRICS.keys()].filter((n) => n.startsWith('rpa_browser_')).length >= 5, 'the gate exposes fewer metrics than expected');
  assert.ok([...METRICS.keys()].filter((n) => n.startsWith('rpa_control_')).length >= 13, "RPA Control's HELP table has fewer metrics than expected");
  assert.equal(METRICS.get('rpa_browser_refused_total'), 'counter');
  assert.equal(METRICS.get('rpa_control_data_channel_open_timeouts_total'), 'counter');
  assert.equal(METRICS.get('rpa_control_audit_outbox_abandoned'), 'gauge');
  assert.equal(QUEUE_PREFIX, 'rpa_queue_');
  assert.ok(MACHINE_SIDE.size >= 5 && MACHINE_SIDE.has('rpa_control_machines'), `the machine side: ${[...MACHINE_SIDE].join(', ')}`);
  assert.ok([...METRICS.keys()].filter((n) => n.startsWith('rpa_queue_')).length >= 12, 'RPA Queue exposes fewer metrics than expected');
  assert.equal(METRICS.get('rpa_queue_items'), 'gauge');
  assert.equal(METRICS.get('rpa_queue_audit_delivered_total'), 'counter');
  assert.equal(METRICS.get('rpa_queue_feeds_demand'), 'gauge');
  assert.equal(METRICS.get('rpa_queue_oldest_ready_seconds'), 'gauge');
  assert.equal(QUEUE_SERIES, 'rpa_control_queue_items');
  assert.ok(!METRICS.has('rpa_control_queue_items'), 'RPA Control has no work queues');
  for (const absent of ['rpa_queue_queue_items', 'rpa_queue_machines', 'rpa_queue_machines_connected', 'rpa_queue_runs_waiting']) assert.ok(!METRICS.has(absent), absent);
  assert.ok(REASONS.includes('capacity') && REASONS.includes('unauthorized'), `refusal reasons: ${REASONS.join(', ')}`);
  for (const label of ['reason', 'status', 'queue', 'feeds', 'pool']) assert.ok(LABELS.has(label), label);
});

/** The names an expression uses: strings, range durations and Grafana variables left out. */
const identifiers = (expr) =>
  expr.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\[[^\]]*\]/g, '').replace(/\$\{?\w+\}?/g, '').match(/[A-Za-z_:][A-Za-z0-9_:]*/g) ?? [];

/** Fails unless expr names only exposed metrics, their labels and the PromQL words below, as the services count them. */
function checkExpr(expr, where) {
  for (const id of identifiers(expr)) {
    assert.ok(METRICS.has(id) || LABELS.has(id) || WORDS.has(id), `${where}: ${id} is not a metric either service exposes (nor a label or a PromQL word this test knows): ${expr}`);
  }
  for (const m of expr.matchAll(/\b(rate|increase)\(\s*([a-z_:][a-z0-9_:]*)/g)) assert.equal(METRICS.get(m[2]), 'counter', `${where}: ${m[1]}() of ${m[2]}, which is not a counter`);
  for (const m of expr.matchAll(/\bdelta\(\s*([a-z_:][a-z0-9_:]*)/g)) assert.equal(METRICS.get(m[1]), 'gauge', `${where}: delta() of ${m[1]}, which is not a gauge`);
  for (const m of expr.matchAll(/\breason="([^"]*)"/g)) assert.ok(REASONS.includes(m[1]), `${where}: the gate has no refusal reason ${m[1]}`);
  // Two installs in one Prometheus stay apart: every aggregation keeps namespace and job.
  assert.doesNotMatch(expr, /\b(sum|min|max|count)\s*\(/, `${where}: an aggregation without by (namespace, job): ${expr}`);
  for (const m of expr.matchAll(/\b(sum|min|max|count)\s+by\s*\(([^)]*)\)/g)) {
    const by = m[2].split(',').map((s) => s.trim());
    assert.ok(by.includes('namespace') && by.includes('job'), `${where}: ${m[0]} drops namespace or job`);
  }
}

/** rpa-alerts.yaml in the layout it is written in (no YAML parser in the workspace root): groups, rules and their fields. */
function parseRules(text) {
  const groups = [];
  let group;
  let rule;
  let block;
  const close = () => {
    if (block) block.rule[block.key] = block.lines.join(block.key === 'expr' ? '\n' : ' ');
    block = undefined;
  };
  for (const line of text.split('\n')) {
    if (block) {
      if (!line.trim()) continue;
      if (line.startsWith(' '.repeat(block.indent))) {
        block.lines.push(line.trim());
        continue;
      }
      close();
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    let m;
    if ((m = /^ {2}- name: (\S+)$/.exec(line))) groups.push((group = { name: m[1], rules: [] }));
    else if ((m = /^ {6}- alert: (\S+)$/.exec(line))) group.rules.push((rule = { alert: m[1] }));
    else if (/^ {8}expr: \|$/.test(line)) block = { rule, key: 'expr', indent: 10, lines: [] };
    else if ((m = /^ {8}for: (\S+)$/.exec(line))) rule.for = m[1];
    else if ((m = /^ {10}severity: (\S+)$/.exec(line))) rule.severity = m[1];
    else if ((m = /^ {10}summary: "([^"]+)"$/.exec(line))) rule.summary = m[1];
    else if (/^ {10}description: >-$/.test(line)) block = { rule, key: 'description', indent: 12, lines: [] };
    else assert.match(line, /^(groups:| {4}rules:| {8}labels:| {8}annotations:)$/, `teach this test the line of rpa-alerts.yaml: ${line}`);
  }
  close();
  return groups;
}

const rulesText = read('deploy/monitoring/rpa-alerts.yaml');
const groups = parseRules(rulesText);
const rules = groups.flatMap((g) => g.rules.map((r) => ({ ...r, group: g.name })));
const page = read('docs/reference/monitoring.md');
/** GitHub's heading anchors of the monitoring page. */
const anchors = page.split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));

test('the rule file has the three groups, each alert with an expression, a wait, a severity and what to do', () => {
  assert.deepEqual(groups.map((g) => g.name), ['rpa-browser', 'rpa-control', 'rpa-queue']);
  assert.ok(rules.length >= 15, `only ${rules.length} alerts parsed`);
  assert.equal(new Set(rules.map((r) => r.alert)).size, rules.length, 'two alerts with one name');
  for (const r of rules) {
    assert.ok(r.expr, `${r.alert}: no expr`);
    assert.match(r.for ?? '', /^\d+[smh]$/, `${r.alert}: for`);
    assert.ok(['page', 'ticket'].includes(r.severity), `${r.alert}: severity ${r.severity}`);
    assert.ok(r.summary && r.description, `${r.alert}: summary and description`);
    const link = `https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/monitoring.md#${r.alert.toLowerCase()}`;
    assert.ok(r.description.endsWith(`See ${link}`), `${r.alert}: the description ends with See ${link}`);
    assert.ok(anchors.includes(r.alert.toLowerCase()), `${r.alert}: docs/reference/monitoring.md has no heading ${r.alert}`);
  }
});

test("each alert expression names only metrics its group's service exposes, keeps namespace and job, and reads counters as counters", () => {
  for (const r of rules) {
    checkExpr(r.expr, r.alert);
    const prefix = GROUP_PREFIX[r.group];
    for (const id of identifiers(r.expr).filter((i) => METRICS.has(i))) assert.ok(id.startsWith(prefix), `${r.alert} in ${r.group} reads ${id}`);
  }
});

test('the unit tests fire and clear each alert, with the annotations of the rule file', () => {
  const tests = read('deploy/monitoring/rpa-alerts.test.yaml');
  assert.match(tests, /^rule_files:\n {2}- rpa-alerts\.yaml$/m);
  // Per test group, each check in order: the alert and whether it expects one firing.
  const checks = [];
  let name;
  let current;
  for (const line of tests.split('\n')) {
    let m;
    if ((m = /^ {2}- name: (.+)$/.exec(line))) name = m[1];
    else if (/^ {6}- eval_time: /.test(line)) checks.push((current = { name }));
    else if ((m = /^ {8}alertname: (\S+)$/.exec(line))) current.alert = m[1];
    else if ((m = /^ {8}exp_alerts:( \[\])?$/.exec(line))) current.fires = !m[1];
  }
  const flat = tests.replace(/\s+/g, ' ');
  for (const r of rules) {
    const mine = checks.filter((c) => c.alert === r.alert);
    const clears = mine.some((c, i) => c.fires && mine.slice(i + 1).some((d) => d.name === c.name && d.fires === false));
    assert.ok(clears, `${r.alert}: no test group where it fires and then clears`);
    assert.ok(tests.includes(`summary: "${r.summary}"`), `${r.alert}: the tests expect another summary`);
    assert.ok(flat.includes(r.description), `${r.alert}: the tests expect another description`);
  }
  for (const c of checks) assert.ok(rules.some((r) => r.alert === c.alert), `the tests check ${c.alert}, which the rule file does not have`);
});

test('the dashboard is valid JSON with a data source and a namespace variable, built-in panels only, and exposed metrics only', () => {
  const dashboard = JSON.parse(read('deploy/monitoring/rpa-dashboard.json'));
  assert.ok(dashboard.schemaVersion >= 39, `schemaVersion ${dashboard.schemaVersion}: Grafana 11 or later`);
  const vars = dashboard.templating?.list ?? [];
  const ds = vars.find((v) => v.name === 'datasource');
  assert.equal(ds?.type, 'datasource');
  assert.equal(ds?.query, 'prometheus');
  const ns = vars.find((v) => v.name === 'namespace');
  assert.equal(ns?.type, 'query');
  assert.equal(ns?.datasource?.uid, '${datasource}');
  for (const id of (ns.query.match(/rpa_[a-z0-9_]+/g) ?? [])) assert.ok(METRICS.has(id), `the namespace variable reads ${id}`);
  for (const id of ['rpa_browser_sessions_capacity', 'rpa_control_leader', 'rpa_queue_leader']) assert.ok(ns.query.includes(id), `the namespace variable does not read ${id}`);
  assert.deepEqual(vars.map((v) => v.name).sort(), ['datasource', 'namespace']);

  const panels = dashboard.panels ?? [];
  assert.deepEqual(panels.filter((p) => p.type === 'row').map((p) => p.title), ['Browser service', 'RPA Control', 'RPA Queue']);
  let exprs = 0;
  for (const p of panels.filter((x) => x.type !== 'row')) {
    assert.equal(p.type, 'timeseries', `${p.title}: a panel type that is not built into Grafana or not used here`);
    assert.equal(p.datasource?.uid, '${datasource}', `${p.title}: data source`);
    assert.ok(p.fieldConfig?.defaults?.unit, `${p.title}: no unit`);
    assert.ok(p.targets?.length > 0, `${p.title}: no query`);
    for (const t of p.targets) {
      checkExpr(t.expr, p.title);
      // Every metric the panel reads is filtered by the namespace variable.
      for (const id of identifiers(t.expr).filter((i) => METRICS.has(i))) {
        const all = t.expr.match(new RegExp(`\\b${id}(?![a-z0-9_])`, 'g')).length;
        const filtered = t.expr.match(new RegExp(`\\b${id}\\{namespace=~"\\$namespace"`, 'g'))?.length ?? 0;
        assert.equal(filtered, all, `${p.title}: ${id} without {namespace=~"$namespace"...}`);
      }
      exprs++;
    }
  }
  assert.ok(exprs >= 25, `only ${exprs} queries`);
});

test('the monitoring page names every metric of the three services, every alert and both files', () => {
  for (const name of METRICS.keys()) assert.ok(page.includes(`\`${name}`), `docs/reference/monitoring.md does not name ${name}`);
  for (const r of rules) assert.ok(page.includes(`### ${r.alert}\n`), `docs/reference/monitoring.md has no section ### ${r.alert}`);
  for (const file of ['deploy/monitoring/rpa-alerts.yaml', 'deploy/monitoring/rpa-dashboard.json']) assert.ok(page.includes(file), file);
});

test("what the Prometheus Operator can read is said for the kube-prometheus-stack version the two examples install", () => {
  // The page and each example's comment describe the operator's role at one version of the chart. A new version in an
  // example fails here until the page and the comments are checked against that version's role and moved with it.
  const flat = (text) => text.replace(/\s+/g, ' ');
  const section = flat(page.slice(page.indexOf('## What the Prometheus Operator can read'), page.indexOf('## The metrics')));
  const version = /kube-prometheus-stack \((\d+\.\d+\.\d+), the version the two examples install\)/.exec(section)?.[1];
  assert.ok(version, 'the section names the version');
  for (const text of ['ClusterRole', 'every namespace', "Prometheus's own role grants no access to Secrets", '`prometheusOperator.namespaces`',
    'resource `helm_release.prometheus`']) assert.ok(section.includes(text), text);
  for (const example of ['eks-managed-terraform-aws-n8n', 'aks-managed-terraform-azurerm-n8n']) {
    const main = read(`deploy/terraform/examples/${example}/main.tf`);
    const release = /^resource "helm_release" "prometheus" \{\n[\s\S]*?^\}$/m.exec(main)?.[0] ?? '';
    assert.match(release, /^ {2}chart {12}= "kube-prometheus-stack"$/m, example);
    assert.equal(/^ {2}version {10}= "([^"]+)"$/m.exec(release)?.[1], version, `${example}: the chart version the page describes`);
    // Its values leave the chart's RBAC as the page describes it: no rbac, serviceAccount or namespaces setting.
    assert.doesNotMatch(release, /rbac|serviceAccount|namespaces/, example);
    const comments = flat(main.split('\n').filter((l) => /^\s*#/.test(l)).map((l) => l.replace(/^\s*#\s?/, '')).join(' '));
    assert.ok(comments.includes(`kube-prometheus-stack ${version} binds it to a ClusterRole`), `${example}: the comment names the version`);
    assert.ok(!comments.includes('Prometheus reads that one only'), example);
    assert.equal(comments.split('the only one of the two a monitor names, so the only one Prometheus is given').length - 1, 2, example);
  }
});
