// The pieces the templates' long expressions share, each written once (scripts/build-templates.mjs reads them).
// Inside {{ … }} in a source file, or in another piece, NAME as a whole word stands for the piece's text. The
// templates hold no Code node, and each {{ … }} block is a scope of its own: that is why a piece is copied into every
// expression that uses it. Spellings that differ (the three HTML escapes) are kept apart, so the bytes of the
// templates stay as they are. A piece with parameters, `const NAME(a, b) =`, is a shape: NAME(x, y) in a source file
// stands for its text with x and y written in, at build time (the template holds no function for it).

// HTML escape for text on a form page: & < > " and ' become entities. The import form.
const ESCAPE_HTML =
  (s) =>
    String(s ?? '').replace(
      /[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );

// The same escape, with the double quote written \" (JavaScript reads it the same). The import form.
const ESCAPE_HTML_QUOTED =
  (s) =>
    String(s ?? '').replace(
      /[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' })[c]
    );

// The same escape, with its parameter named ch. The import form, Review and approve.
const ESCAPE_HTML_CH =
  (s) =>
    String(s ?? '').replace(
      /[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
    );

// Compares the approved steps (bot: found, name, version, steps) with the steps typed (text, '' for none). Returns
// { steps, changed, unchanged, compared }: compared is the line the review page shows (unchanged, cannot be compared,
// or which steps and which other signed fields changed, step by step, spacing and key order aside). The import form,
// Compared with the approved version and Compared with the running version.
const COMPARE_STEPS =
  (bot, typed) => {
    const n = String(bot.version);
    const who = String(bot.name ?? '') + ': ';
    if (typed.trim() === '') return {
      steps: String(bot.steps ?? ''),
      changed: false,
      unchanged: true,
      compared: who + 'unchanged from the approved version ' + n + '.'
    };
    // "{ }" and "} }" keep their space: two closing braces side by side would end the expression here.
    const parse = (s) => { try { return JSON.parse(String(s)); } catch (e) { return undefined; } };
    const asDoc = (v) => (Array.isArray(v) ? { steps: v } : v);
    const canon = (v) => (
      Array.isArray(v)
        ? '[' + v.map(canon).join(',') + ']'
        : v !== null && typeof v === 'object'
        ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
        : JSON.stringify(v === undefined ? null : v)
    );
    const was = asDoc(parse(bot.steps));
    const now = asDoc(parse(typed));
    const out = (compared, unchanged) => ({ steps: typed, changed: true, unchanged, compared });
    const usable = (d) => d !== null && typeof d === 'object' && Array.isArray(d.steps);
    if (bot.found !== true || !usable(was) || !usable(now)) return out(
      who
        + 'could not be compared with the approved version'
        + (bot.found === true ? ' ' + n : '')
        + ': read every step.',
      false
    );
    const a = was.steps.map(canon);
    const b = now.steps.map(canon);
    const steps = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (
      i >= a.length || i >= b.length || a[i] !== b[i]
    ) steps.push(i + 1);
    const labels = [
      ['startUrl', 'the start site'],
      ['app', 'the app'],
      ['interrupts', 'the pop-up handlers'],
      ['surface', 'browser or desktop']
    ];
    const others = [...new Set(Object.keys(was).concat(Object.keys(now)))].filter(
      (k) => !['name', 'version', 'steps', 'signature', 'approvedBy'].includes(k)
        && canon(was[k]) !== canon(now[k])
    ).sort().map((k) => (labels.find((p) => p[0] === k) || [k, 'the field ' + k])[1]);
    if (steps.length === 0 && others.length === 0) return out(
      who + 'unchanged from the approved version ' + n + '.', true
    );
    const leaves = (v, path, acc) => {
      if (Array.isArray(v) && v.length) v.forEach((x, i) => leaves(x, path.concat([i]), acc));
      else if (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) Object.keys(v).forEach(
        (k) => leaves(v[k], path.concat([k]), acc)
      );
      else acc[JSON.stringify(path)] = v;
      return acc;
    };
    const cut = (s) => ((c) => (c.length > 60 ? c.slice(0, 59).join('') + '…' : s))(Array.from(s));
    const show = (v) => (
      v === undefined
        ? '(none)'
        : typeof v === 'string'
        ? '"' + cut(v.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')) + '"'
        : cut(JSON.stringify(v))
    );
    const word = (path) => (
      (keys) => (
        (k, p) => (
          k === 'intent'
            ? 'description'
            : k === 'goto'
            ? 'address'
            : k === 'value' && p === 'fill'
            ? 'typed value'
            : (k === 'value' || k === 'option') && p === 'select'
            ? 'chosen option'
            : k === 'name'
            ? 'control name'
            : k === 'label'
            ? 'field label'
            : k === 'text'
            ? 'visible text'
            : k === 'css'
            ? 'selector'
            : k ?? 'value'
        )
      )(keys[keys.length - 1], keys[keys.length - 2])
    )(path.filter((x) => typeof x === 'string'));
    const fields = (x, y) => (
      (p, q) => (
        (keys) => (
          keys.length > 3
            ? 'several fields'
            : keys.length === 0
            ? 'changed'
            : keys.map((k) => word(JSON.parse(k)) + ' ' + show(p[k]) + ' → ' + show(q[k])).join(', ')
        )
      )(
        [...new Set(Object.keys(p).concat(Object.keys(q)))].filter(
          (k) => !(k in p) || !(k in q) || canon(p[k]) !== canon(q[k])
        )
      )
    )(leaves(x, [], { }), leaves(y, [], { }));
    const numbers = (list) => (list.length === 1 ? 'step ' : 'steps ') + list.join(', ');
    const counts = b.length === a.length
      ? ''
      : ' ' + b.length + ' steps now, ' + a.length + ' in the approved version.';
    const tail = (parts) =>
      out(
        who
          + 'changed from the approved version '
          + n
          + ': '
          + parts.concat(others.length ? [others.join(', ')] : []).join('; ')
          + '.'
          + counts,
        false
      );
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let end = 0;
    while (end < a.length - head && end < b.length - head && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const ra = a.length - head - end;
    const rb = b.length - head - end;
    if (ra * rb > 250000 || ra > 2000 || rb > 2000) return tail(
      (
        steps.length
          ? [
            steps.slice(0, 3).map(
              (s) => 'step '
                + s
                + ': '
                + (
                  s > a.length
                    ? 'added'
                    : s > b.length
                    ? 'removed'
                    : fields(was.steps[s - 1], now.steps[s - 1])
                )
            ).join('; ')
              + (steps.length > 3 ? '; and more: ' + numbers(steps.slice(3)) : '')
          ]
          : []
      ).concat(
        ['compared step by step in place, because there are too many steps to line up: after a step added or taken out, every later step reads as changed']
      )
    );
    const L = [];
    for (let i = ra; i >= 0; i--) {
      L[i] = [];
      for (let j = rb; j >= 0; j--) L[i][j] = i === ra || j === rb
        ? 0
        : a[head + i] === b[head + j]
        ? L[i + 1][j + 1] + 1
        : Math.max(L[i + 1][j], L[i][j + 1]);
    }
    const gaps = [];
    const common = [];
    let gapWas = [];
    let gapNow = [];
    const flush = () => {
      if (gapWas.length || gapNow.length) gaps.push([gapWas, gapNow]); gapWas = []; gapNow = [];
    };
    let i = 0;
    let j = 0;
    while (i < ra || j < rb) {
      if (i < ra && j < rb && a[head + i] === b[head + j]) {
        flush(); common.push([head + i, head + j]); i++; j++;
      } else if (j >= rb || (i < ra && L[i + 1][j] >= L[i][j + 1])) { gapWas.push(head + i); i++; } else {
        gapNow.push(head + j); j++;
      }
    }
    flush();
    const intentOf = (s) => (
      s !== null && typeof s === 'object' && typeof s.intent === 'string' ? s.intent.trim() : ''
    );
    const gapOfWas = [];
    const gapOfNow = [];
    gaps.forEach(
      (g, x) => { g[0].forEach((r) => { gapOfWas[r] = x; }); g[1].forEach((s) => { gapOfNow[s] = x; }); }
    );
    const pairs = [];
    const usedWas = new Set();
    const usedNow = new Set();
    const pair = (r, s) => { pairs.push([r, s]); usedWas.add(r); usedNow.add(s); };
    const byCanon = new Map();
    gaps.forEach(
      (g) =>
        g[1].forEach(
          (s) => {
            if (!byCanon.has(b[s])) byCanon.set(b[s], { list: [], at: 0 }); byCanon.get(b[s]).list.push(s);
          }
        )
    );
    gaps.forEach(
      (g) =>
        g[0].forEach(
          (r) => {
            const hit = byCanon.get(a[r]); if (hit && hit.at < hit.list.length) pair(r, hit.list[hit.at++]);
          }
        )
    );
    const restWas = gaps.flatMap((g) => g[0]).filter((r) => !usedWas.has(r));
    const restNow = gaps.flatMap((g) => g[1]).filter((s) => !usedNow.has(s));
    const tally = (list, steps) =>
      list.reduce(
        (m, q) => ((t) => (t === '' ? m : m.set(t, (m.get(t) || 0) + 1)))(intentOf(steps[q])), new Map()
      );
    const countWas = tally(restWas, was.steps);
    const countNow = tally(restNow, now.steps);
    const nowOf = new Map();
    restNow.forEach(
      (s) => { if (countNow.get(intentOf(now.steps[s])) === 1) nowOf.set(intentOf(now.steps[s]), s); }
    );
    restWas.forEach(
      (r) => {
        const s = countWas.get(intentOf(was.steps[r])) === 1 ? nowOf.get(intentOf(was.steps[r])) : undefined;
        if (s !== undefined && gapOfNow[s] !== gapOfWas[r]) pair(r, s);
      }
    );
    // The work is bounded before any is done (a steps document is typed or imported, so it is not trusted to be small):
    // the leftovers of every gap together make at most 40,000 pairs of steps (the engine allows 200 steps, so 200 against
    // 200), a step is read to at most 200 fields and 12 levels deep (a step has a few dozen), and the fields compared in
    // all (pairs times the fields of the earlier step) stay under 2,000,000. Above any of these the leftovers are paired
    // by position, as before. Each step's fields are written out once, and each pair is compared once.
    const CELLS = 40000;
    const FIELDS = 200;
    const DEPTH = 12;
    const WORK = 2000000;
    const fieldsOf = (st) => {
      const acc = { };
      let n = 0;
      const walk = (v, path, d) => {
        if (n > FIELDS || d > DEPTH) { n = FIELDS + 1; return; }
        if (Array.isArray(v) && v.length) {
          for (let k = 0; k < v.length && n <= FIELDS; k++) walk(v[k], path + '/' + k, d + 1);
        } else if (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) {
          Object.keys(v).slice(0, FIELDS + 1).forEach((k) => { if (n <= FIELDS) walk(v[k], path + '/' + JSON.stringify(k), d + 1); });
        } else if (++n <= FIELDS) acc[path] = canon(v);
      };
      walk(st, '', 0);
      return n > FIELDS ? null : acc;
    };
    const leftovers = gaps.map(
      (g) => [g[0].filter((r) => !usedWas.has(r)), g[1].filter((s) => !usedNow.has(s))]
    );
    const cells = leftovers.reduce((m, g) => m + g[0].length * g[1].length, 0);
    const fieldsWas = new Map();
    const fieldsNow = new Map();
    let lined = cells <= CELLS;
    if (lined) {
      leftovers.forEach(
        (g) => {
          g[0].forEach((r) => { if (lined && !fieldsWas.has(r)) { fieldsWas.set(r, fieldsOf(was.steps[r])); lined = fieldsWas.get(r) !== null; } });
          g[1].forEach((s) => { if (lined && !fieldsNow.has(s)) { fieldsNow.set(s, fieldsOf(now.steps[s])); lined = fieldsNow.get(s) !== null; } });
        }
      );
    }
    if (lined) {
      lined = leftovers.reduce(
        (m, g) => m + g[0].reduce((t, r) => t + Object.keys(fieldsWas.get(r)).length, 0) * g[1].length, 0
      ) <= WORK;
    }
    const verbs = [
      'goto', 'signIn', 'click', 'fill', 'select', 'check', 'clickAll', 'waitFor', 'paginate', 'extract', 'submit',
      'download', 'popup', 'detect', 'screenshot', 'pdf', 'read', 'extractTable', 'press', 'hover'
    ];
    const kindOf = (st) => (
      st !== null && typeof st === 'object' ? Object.keys(st).filter((k) => verbs.includes(k)) : []
    );
    // The same kind of step: a verb in common (waitFor can also ride along on another step), or no verb on either.
    const alike = (k, l) => (k.length === 0 && l.length === 0) || k.some((v) => l.includes(v));
    const likenessAt = new Map();
    // -1: not the same kind of step; else how many fields (by path and value) the two share. Each pair once.
    const likeness = (r, s) => {
      const key = r + ',' + s;
      if (!likenessAt.has(key)) {
        const p = fieldsWas.get(r);
        const q = fieldsNow.get(s);
        likenessAt.set(
          key,
          alike(kindOf(was.steps[r]), kindOf(now.steps[s]))
            ? Object.keys(p).filter((k) => k in q && p[k] === q[k]).length
            : -1
        );
      }
      return likenessAt.get(key);
    };
    const changed = [];
    const gone = [];
    const added = [];
    leftovers.forEach(
      (g) => {
        const w = g[0];
        const v = g[1];
        if (!lined) {
          const k = Math.min(w.length, v.length);
          for (let x = 0; x < k; x++) changed.push([w[x], v[x]]);
          w.slice(k).forEach((r) => gone.push(r));
          v.slice(k).forEach((s) => added.push(s));
          return;
        }
        // The leftovers of one gap are lined up by what they do, not by position: a step is paired with another only
        // when both do the same kind of thing (the same verb), and the pairs, in order, are those that share the most
        // fields. A step put in beside a changed one is then added, not a change of its neighbour.
        const M = [];
        for (let x = w.length; x >= 0; x--) {
          M[x] = [];
          for (let y = v.length; y >= 0; y--) {
            M[x][y] = x === w.length || y === v.length
              ? 0
              : Math.max(M[x + 1][y], M[x][y + 1], likeness(w[x], v[y]) < 0 ? 0 : M[x + 1][y + 1] + 1 + likeness(w[x], v[y]));
          }
        }
        let x = 0;
        let y = 0;
        while (x < w.length || y < v.length) {
          if (x < w.length && y < v.length && likeness(w[x], v[y]) >= 0 && M[x][y] === M[x + 1][y + 1] + 1 + likeness(w[x], v[y])) {
            changed.push([w[x], v[y]]); x++; y++;
          } else if (y >= v.length || (x < w.length && M[x][y] === M[x + 1][y])) { gone.push(w[x]); x++; } else {
            added.push(v[y]); y++;
          }
        }
      }
    );
    const moved = [];
    const movedAt = new Set();
    const move = (p) => { if (!movedAt.has(p[0])) { moved.push(p); movedAt.add(p[0]); } };
    pairs.forEach(
      (p) => {
        if (a[p[0]] !== b[p[1]]) changed.push(p);
        else if (p[0] !== p[1]) move(p);
        if (p[0] === p[1]) common.filter((c) => (c[0] < p[0] && c[1] > p[1]) || (c[0] > p[0] && c[1] < p[1])).forEach(move);
      }
    );
    moved.sort((m, q) => m[0] - q[0]);
    changed.sort((m, q) => m[0] - q[0]);
    added.sort((m, q) => m - q);
    gone.sort((m, q) => m - q);
    const words = (s) => (
      s !== null && typeof s === 'object' && typeof s.intent === 'string' && s.intent.trim() !== ''
        ? ' (' + show(s.intent) + ')'
        : ''
    );
    return tail(
      [].concat(
        gone.length
          ? [
            'removed: '
              + gone.slice(0, 3).map((r) => 'step ' + (r + 1) + words(was.steps[r])).join(', ')
              + (gone.length > 3 ? ', and ' + numbers(gone.slice(3).map((r) => r + 1)) : '')
          ]
          : [],
        added.length ? ['added: ' + numbers(added.map((s) => s + 1))] : [],
        moved.length
          ? [
            'moved: '
              + moved.slice(0, 3).map(
                (m) => 'step ' + (m[0] + 1) + words(was.steps[m[0]]) + ' is now step ' + (m[1] + 1)
              ).join(', ')
              + (moved.length > 3 ? ', and ' + (moved.length - 3) + ' more' : '')
          ]
          : [],
        changed.length
          ? [
            changed.slice(0, 3).map(
              (p) => 'step '
                + (p[0] + 1)
                + (p[0] === p[1] ? '' : ' (now step ' + (p[1] + 1) + ')')
                + ': '
                + fields(was.steps[p[0]], now.steps[p[1]])
            ).join('; ')
              + (
                changed.length > 3
                  ? '; and more changed: '
                    + (changed.length === 4 ? 'step ' : 'steps ')
                    + changed.slice(3).map(
                      (p) => (p[0] + 1) + (p[0] === p[1] ? '' : ' (now ' + (p[1] + 1) + ')')
                    ).join(', ')
                  : ''
              )
          ]
          : []
      )
    );
  };

// Sign steps' check before the review page (its first item), or {} when Sign steps did not run. The import form, Review
// and approve.
const SIGN_STEPS_JSON =
  $('Sign steps').isExecuted ? $('Sign steps').first().json : {};

// The approved version (The approved version) when it is a version of the step list l, the parameter of the function
// it is written in; otherwise null. The import form, Review and approve.
const APPROVED_OF_LIST =
  $('The approved version').isExecuted
    && $('The approved version').first().json.name === l.name
    && typeof $('The approved version').first().json.steps === 'string'
    ? $('The approved version').first().json
    : null;

// Imported: how many steps, how many were not translated and how many were removed as secrets. The import form, the two
// last pages (Imported and Imported, with the workflow file).
const IMPORTED_COUNTS =
  (
    (r) => (
      (u, k) => r.steps
        + (r.steps === 1 ? ' step' : ' steps')
        + (
          u || k
            ? '; '
              + [u ? u + ' not translated' : '', k ? k + ' removed as secrets' : ''].filter((x) => x).join(', ')
            : ''
        )
        + '.'
    )(
      r.items.filter((i) => i.kind === 'untranslated').length,
      r.items.filter((i) => i.kind === 'secret').length
    )
  )($('Import steps').first(0).json.report);

// The outcome, a line each: after Review and approve, what was signed, signed again, changed, rejected or refused and
// why; without it, how many step lists passed the replay and wait for approval in RPA: Approve by email (only those
// Approve steps started an approval for), the step lists not sent because they need a request allowed (approved on
// this form only), or that Approve steps names no workflow or is turned off. /not on the Approver Allowlist/ matches
// the refusal of Sign steps. The import form, the two last pages.
const IMPORTED_RESULT =
  $('Review and approve').isExecuted
    ? (
      (drafts, signed, refused, b, same, e, approved) => [
        ((r, a) => r ? a + ' of ' + r + (r === 1 ? ' step list' : ' step lists') + ' passed the replay.' : '')(
          drafts.filter((d) => d.surface !== 'desktop' && !d.forApproval).length,
          drafts.filter((d) => d.adopted).length
        )
      ].concat(
        signed.map(
          (s) => (
            (r) => s.status === 'active'
              ? (
                !b
                  ? (
                    r
                      ? 'Approved and signed: '
                        + e(s.name)
                        + ' version '
                        + e(s.version)
                        + ' is now the version that runs, replacing version '
                        + e(r.version)
                        + '.'
                      : 'Approved and signed: '
                        + e(s.name)
                        + ' version '
                        + e(s.version)
                        + ' is now the version that runs under that name.'
                  )
                  : same
                  ? 'Signed again: '
                    + e(s.name)
                    + ' version '
                    + e(s.version)
                    + (
                      !Array.isArray(s.writeSteps)
                        ? ', unchanged'
                        : approved === null
                        ? ', steps unchanged'
                        : (
                          (add, drop, say) => (
                            add.length + drop.length === 0
                              ? ', unchanged'
                              : ', steps unchanged; write marks changed from version '
                                + e(b.version)
                                + ': '
                                + [
                                  add.length ? 'added ' + say(add) : '',
                                  drop.length ? 'removed ' + say(drop) : ''
                                ].filter((x) => x).join('; ')
                          )
                        )(
                          s.writeSteps.filter((w) => !approved.some((x) => x.step === w.step)),
                          approved.filter((x) => !s.writeSteps.some((w) => w.step === x.step)),
                          (list) =>
                            list.map(
                              (w) => 'step '
                                + e(w.step)
                                + ' ('
                                + e(String(w.intent ?? '').replace(/\s+/g, ' ').trim())
                                + ')'
                            ).join(', ')
                        )
                    )
                    + '.'
                  : 'Changed: '
                    + e(s.name)
                    + ' version '
                    + e(s.version)
                    + ' is now the version that runs, replacing version '
                    + e(b.version)
                    + '.'
              )
                + (s.writeLine ? ' ' + e(s.writeLine) + '.' : '')
                + (s.groupLine ? ' ' + e(s.groupLine) + '.' : '')
                + (s.allowLine ? ' ' + e(s.allowLine) + '.' : '')
              : !b
              ? 'Rejected: '
                + e(s.name)
                + ' version '
                + e(s.version)
                + '. Nothing was signed.'
                + (r ? ' Version ' + e(r.version) + ' keeps running.' : '')
              : 'Nothing changed: ' + e(b.name) + ' version ' + e(b.version) + ' keeps running.'
          )(
            b
              ? null
              : ($('What it replaces').isExecuted ? $('What it replaces').first().json.running : []).find(
                (x) => x.name === s.name
              )
          )
        ),
        refused.map(
          (f) => 'Not signed'
            + (
              f.details && f.details.name ? ': ' + e(f.details.name) + ' version ' + e(f.details.version) : ''
            )
            + '. '
            + e(f.error)
            + (/[.!?]$/.test(String(f.error ?? '')) ? '' : '.')
            + (
              /not on the Approver Allowlist/.test(String(f.error))
                ? ' Ask the person who set up this form to approve it, or to put you on its Approver Allowlist.'
                : /Approver Allowlist holds more than one address/.test(String(f.error))
                ? ' This form signs in with Basic Auth, so it cannot tell who approved: in this workflow, keep one address on Sign steps → Approver Allowlist (with Basic Auth that address is recorded as the approver).'
                : ''
            )
            + (
              (r) => (
                r ? '\nNothing changed: ' + e(r.name) + ' version ' + e(r.version) + ' keeps running.' : ''
              )
            )(
              b || !f.details
                ? null
                : ($('What it replaces').isExecuted ? $('What it replaces').first().json.running : []).find(
                  (x) => x.name === f.details.name
                )
            )
        ),
        signed.length + refused.length
          ? []
          : ['Nothing was signed: the review page was not answered in time.'],
        b && !signed.length
          ? ['Nothing changed: ' + e(b.name) + ' version ' + e(b.version) + ' keeps running.']
          : []
      ).filter((x) => x).join('\n')
    )(
      $('Import steps').first(0).json.drafts,
      $('Sign steps').isExecuted
        ? $('Sign steps').all(0).map((i) => i.json).filter((j) => j.checkOnly !== true)
        : [],
      $('Sign steps').isExecuted ? $('Sign steps').all(1).map((i) => i.json) : [],
      $('Change or sign again').isExecuted ? $('The bot to change').first().json : null,
      $('Compared with the approved version').isExecuted
        && $('Compared with the approved version').first().json.unchanged === true,
      ESCAPE_HTML,
      (
        (r, k) => (
          r !== null
            && Boolean(k.approvedVersion)
            && k.approvedVersion.signatureFits === true
            && String(k.approvedVersion.version) === String(r.version)
            ? (
              (d) => (
                Array.isArray(d)
                  ? d.map(
                    (x, i) => (
                      x !== null && typeof x === 'object' && x.write === true
                        ? { step: i + 1, intent: x.intent }
                        : null
                    )
                  ).filter((x) => x)
                  : null
              )
            )(
              (
                (t) => {
                  try {
                    const d = JSON.parse(String(t));
                    return Array.isArray(d) ? d : d && Array.isArray(d.steps) ? d.steps : null;
                  } catch (x) { return null; }
                }
              )(r.steps)
            )
            : null
        )
      )(
        $('The approved version').isExecuted
          && typeof $('The approved version').first().json.steps === 'string'
          ? $('The approved version').first().json
          : null,
        $('Sign steps').isExecuted
          // "{ }" and "} }" keep their space: two closing braces side by side would end the expression here.
          ? ($('Sign steps').all(0, 0).map((i) => i.json).find((j) => j.checkOnly === true) ?? { })
          : { }
      )
    )
    : $('Settings').first().json.approval === 'by email' && !$('Approve steps').params.workflowId?.value
    ? 'Nothing was sent for approval: Settings say approval by email, but Approve steps names no workflow. Follow the sticky Approval by email, or set approval to on this form.'
    : (
      (drafts, lists, sent, why) => (
        (held, isSent) => (
          (r, a, aSent, d, n, off) => [
            r
              ? a
                + ' of '
                + r
                + (r === 1 ? ' step list' : ' step lists')
                + ' passed the replay'
                + (
                  aSent === 0 || off
                    ? '.'
                    : aSent === a
                    ? (a === 1 ? ' and is' : ' and are') + ' waiting for approval in RPA: Approve by email.'
                    : '; ' + aSent + ' of them ' + (aSent === 1 ? 'is' : 'are') + ' waiting for approval in RPA: Approve by email.'
                )
              : ''
          ].concat(
            why,
            held.map(
              (l) => (
                (b) => (ESCAPE_HTML)(l.name)
                  + ' was not sent for approval by email: the import\'s test run '
                  + (
                    l.evidence.stoppedAt !== undefined
                      ? 'stopped at step ' + (ESCAPE_HTML)(l.evidence.stoppedAt) + ', at a request the steps send'
                      : 'blocked ' + (b === 1 ? 'a request' : b + ' requests') + ' the steps send'
                  )
                  + ', and approval by email cannot allow a request. Approve it on this form, where the requests it needs can be ticked: set approval to on this form in this workflow\'s Settings (or use an import form that approves on the form), then import the file again.'
              )([].concat(l.evidence.blocked ?? []).length + Number(l.evidence.blockedMore ?? 0))
            ),
            off
              ? ['Nothing was sent for approval: Approve steps is turned off. Turn it on (sticky Approval by email), or set approval to on this form.']
              : [
                d
                  ? d
                    + (d === 1 ? ' desktop step list is' : ' desktop step lists are')
                    + ' waiting '
                    + (aSent ? 'there too' : 'for approval in RPA: Approve by email')
                    + ', not replayed: review every step and tick the steps that save, send or submit.'
                  : '',
                n
                  ? n
                    + (n === 1 ? ' browser step list is' : ' browser step lists are')
                    + ' waiting '
                    + (aSent || d ? 'there too' : 'for approval in RPA: Approve by email')
                    + ', not replayed because the steps submit a form, download through a form, type a secret or change a password: check every step, the target of each form and each download.'
                  : ''
              ]
          ).filter(part => part).join(' ')
        )(
          drafts.filter(d => d.surface !== 'desktop' && !d.forApproval).length,
          drafts.filter(d => d.adopted).length,
          drafts.filter(d => d.adopted && isSent(d)).length,
          drafts.filter(d => d.forApproval && d.surface === 'desktop' && isSent(d)).length,
          drafts.filter(d => d.forApproval && d.surface !== 'desktop' && isSent(d)).length,
          $('Settings').first().json.approval === 'by email'
            && lists.some((l) => !held.includes(l))
            && sent.length === 0
        )
      )(
        lists.filter(
          (l) => l.evidence
            && (
              l.evidence.stoppedAt !== undefined
                || [].concat(l.evidence.blocked ?? []).length > 0
                || Number(l.evidence.blockedMore ?? 0) > 0
            )
        ),
        (d) => sent.includes(d.name)
      )
    )(
      $('Import steps').first(0).json.drafts,
      $('Import steps').all(1).map((i) => i.json),
      // The step lists Approve steps started an approval for: n8n marks each such item with its subExecution. Turned off,
      // n8n passes the items on without one.
      $('Approve steps').isExecuted
        ? $('Approve steps').all().filter((i) => i.metadata && i.metadata.subExecution).map((i) => i.json.name)
        : [],
      $('Import steps').first(0).json.drafts.filter(
        d => d.surface !== 'desktop' && !d.forApproval && !d.adopted && d.reason
      ).map((d) => [d.name, d.reason].map(ESCAPE_HTML).join(': '))
    );

// For each step list signed and active that types a secret: the RPA Secret Variables credential to make or add to, and
// the names to copy into it. A many-accounts bot's new password (accountVariables) is each account's own: it is not
// copied into the credential, which holds one value; the page says where it comes from. The import form, the two last
// pages.
const IMPORTED_SECRETS =
  $('Review and approve').isExecuted && $('Sign steps').isExecuted && !$('Change or sign again').isExecuted
    ? (
      (drafts, signed, e) =>
        signed.filter((s) => s.status === 'active').map((s) => drafts.find((d) => d.name === s.name)).filter(
          (d) => d && [].concat(d.secretVariables ?? []).length
        ).map(
          (d) => (
            (own, single) => (
              single.length
                ? '\n\n'
                  + e(d.name)
                  + ' types a secret. In n8n, make an RPA Secret Variables credential (+ → New credential), or add these to the one you have for this app or site; select it on the bot\'s RPA node, and copy these into it:\nCredential: <code>RPA Secret Variables</code>'
                  + single.map((v) => '\nName: <code>' + e(v) + '</code>').join('')
                  + (d.mayBeTypedInto ? '\nMay Be Typed Into: <code>' + e(d.mayBeTypedInto) + '</code>' : '')
                  + '\nType the value there only: this form never asks for it.'
                : ''
            )
              + (
                own.length
                  ? '\n\n'
                    + e(d.name)
                    + ' sets a new password for each account: '
                    + own.map((v) => '<code>' + e(v) + '</code>').join(', ')
                    + ' comes from each account\'s data, in the same item as its user name and password, not from an RPA Secret Variables credential. The workflow file reads it in the RPA node\'s Options → Variables.'
                  : ''
              )
          )(
            [].concat(d.accountVariables ?? []),
            [].concat(d.secretVariables).filter((v) => ![].concat(d.accountVariables ?? []).includes(v))
          )
        ).join('')
    )(
      [].concat($('Import steps').first(0).json.drafts ?? []),
      $('Sign steps').all(0).map((i) => i.json).filter((j) => j.checkOnly !== true),
      ESCAPE_HTML_QUOTED
    )
    : '';

// Why steps are not sent for approval by email, after "Not sent for approval: ", from the Repaired steps item j and the
// name n (already shown as its place needs it): browser steps the import's test run stopped in (partly replayed) or
// whose test run blocked a request they send, which only the import form can allow; or repaired desktop steps that are
// not higher than the version in use. The approval-by-email workflow, Not a higher version and Email refusal.
const REFUSAL_REASON =
  (j, n) => (
    (blocked) => (
      j.evidence?.stoppedAt !== undefined
        ? 'steps version ' + j.version + ' for ' + n
          + ' stopped in the import\'s test run at a request they send. Approve it on the import form, where the requests it needs can be ticked'
        : blocked > 0
        ? 'the import\'s test run of steps version ' + j.version + ' for ' + n + ' blocked '
          + (blocked === 1 ? 'a request they send' : blocked + ' requests they send')
          + ', and approval by email cannot allow '
          + (blocked === 1 ? 'one: approved by email, the steps would stop at it' : 'them: approved by email, the steps would stop at the first')
          + ' on every run. Approve it on the import form, where the requests it needs can be ticked'
        : 'repaired desktop steps version ' + j.version + ' for ' + n + ' are not higher than the version in use'
    )
  )([].concat(j.evidence?.blocked ?? []).length + Number(j.evidence?.blockedMore ?? 0));

// Text from a run, for an email: &, < and > become look-alike characters, a backslash before n a full-width one, a line
// break a space (unless lines), and each address gets a zero-width space after :// and each dot, so mail programs do
// not make a link of it (file names such as report.pdf are left alone). The approval-by-email workflow.
const LOOKALIKE =
  (s, lines) =>
    String(s ?? '').replace(
      lines ? /[&<>]|\\(?=n)/g : /[&<>\r\n\u2028\u2029]|\\(?=n)/g,
      (c) => ({ '&': '\uff06', '<': '\u2039', '>': '\u203a', '\\': '\uff3c' })[c] ?? ' '
    ).replace(
      /\b[a-z][a-z0-9+.-]*:\/\/[^\s\u2039\u203a]*|\b(?:[a-z0-9-]+\.)+(?!(?:csv|tsv|xlsx?|pdf|txt|json|xml|zip|docx?|pptx?|png|jpe?g|gif|html?|js|ts|exe|dll|msi)\b)[a-z]{2,}\b[^\s\u2039\u203a]*/gi,
      (u) => u.split('://').join(':\u200b//').split('.').join('.\u200b')
    );

// A Repaired steps item compared with the version it repairs (COMPARE_STEPS, the import review page's words), or ''
// when there is none to compare with: a first version, or no row of that name and version that was approved (active or
// superseded, with a signature and Approved By) and whose signature fits (Check the approved version, Check Only, the
// check a run makes). Never a row nothing verified: an edited, pending, rejected or added row is not compared with. The
// approval-by-email workflow, Email repaired steps and Ask for approval. No optional chaining on an indexed value
// (`list[n]?.field`): in n8n 2.45, in the same expression as COMPARE_STEPS, it gave undefined, so the comparison was
// never shown (seen live; the same text in plain JavaScript showed it).
const COMPARED_WITH_BASE =
  (repaired) => (
    (approvedRow) => (
      approvedRow
        ? (COMPARE_STEPS)(
          { found: true, name: repaired.name, version: approvedRow.version, steps: approvedRow.steps },
          JSON.stringify(repaired.steps)
        ).compared
        : ''
    )
  )(
    typeof repaired.baseVersion !== 'number' || !$('The approved version').isExecuted || !$('Check the approved version').isExecuted
      ? undefined
      : (
        (storedRows, signatureChecks) => storedRows.filter(
          (stored, at) => stored.name === repaired.name
            && stored.version === repaired.baseVersion
            && ['active', 'superseded'].includes(stored.status)
            && typeof stored.steps === 'string'
            && stored.steps !== ''
            && typeof stored.signature === 'string'
            && stored.signature !== ''
            && typeof stored.approvedBy === 'string'
            && stored.approvedBy !== ''
            && signatureChecks.length === storedRows.length
            && ((check) => Boolean(check && check.approvedVersion && check.approvedVersion.signatureFits === true))(signatureChecks[at])
        ).sort(
          (first, second) => (first.status === 'active' ? 0 : 1) - (second.status === 'active' ? 0 : 1)
        )[0]
      )(
        $('The approved version').all().map((found) => found.json),
        $('Check the approved version').all().map((checked) => checked.json)
      )
  );

// Whether the description of a change-list entry x of the item j (reviewChanges) is the AI's: the step it names is
// labelled so in j's reviewSteps (byAi). The approval-by-email workflow, Email repaired steps and Ask for approval.
const CHANGE_BY_AI =
  (j, x) => (
    (r) => (
      r !== null && typeof r === 'object'
        && (
          x.onEachPage
            ? (Array.isArray(r.each) ? r.each : []).some((y) => y.byAi === true && y.text === x.text)
            : r.byAi === true
        )
    )
  )(Array.isArray(j.reviewSteps) && typeof x.step === 'number' ? j.reviewSteps[x.step - 1] ?? null : null);

// The sentence Stop and Error ends a failed run with, from a run log row r (code, name, message, guidance), exactly as
// the workflow the import form hands over words it (import/workflow.ts STOP_MESSAGE). The scheduled bot example, Stop
// and Error.
const STOP_SENTENCE =
  (r) => 'The run failed: ' + (r.code || 'config_error') + ' on ' + (r.name || 'the steps') + '.' + (r.message ? ' ' + String(r.message).charAt(0).toUpperCase() + String(r.message).slice(1) + (/[.!?…]$/.test(String(r.message)) ? '' : '.') : '') + (r.guidance ? ' What to do: ' + r.guidance : '') + (r.message || r.guidance ? '' : ' Run steps in this execution has the message.');

// The steps of this feed's name that hold AI Repair, as sentences: the newest version that waits for approval (an
// unexpired pending row, as Run steps' AI Repair reads Get pending), why AI Repair is off and how to approve it; and
// the newest version that was approved but could not be signed (a failed row newer than the version in use), why AI
// Repair is off and how to let it repair again. '' when neither holds. The scheduled bot example, Alert on failure and
// Stop and Error.
const REPAIR_WAITING =
  (
    (rows, inUse) => (
      (waiting, failed) => [
        waiting.length
          ? 'Steps version '
            + Math.max(...waiting.map((r) => Number(r.version) || 0))
            + ' for '
            + $('Settings').first().json.name
            + ' are waiting for approval, so AI Repair is off until they are approved, rejected or expire.'
            + ' To approve them, open the approval email that RPA: Approve by email sent and click Approve; the next run uses them.'
          : '',
        failed.length
          ? 'Steps version '
            + Math.max(...failed.map((r) => Number(r.version) || 0))
            + ' for '
            + $('Settings').first().json.name
            + ' were approved but could not be signed (RPA: Approve by email mailed the approver why), so AI Repair is off: a new repair would fail the same way.'
            + ' Once the cause is fixed, delete that row (status failed) in playwright_steps, and the next run repairs again.'
          : ''
      ].filter((x) => x).join(' ')
    )(
      rows.filter((r) => r.status !== 'failed' && DateTime.fromISO(r.expiresAt) > $now),
      rows.filter((r) => r.status === 'failed' && !(Number(r.version) <= inUse))
    )
  )(
    $('Get pending').isExecuted ? $('Get pending').all().map((i) => i.json).filter((r) => r.hash) : [],
    Number(($('Get active steps').isExecuted ? $('Get active steps').first().json.version : 0) ?? 0)
  );

// The approved version a desktop AI repair started from, lined up with the repaired steps, or null: only the ACTIVE row of
// that name and base version (the version in use), with a signature and Approved By, whose signature fits (Check the
// approved version, Check Only). A superseded base is never compared with and never pre-ticks: DESKTOP_IN_USE says so. `at[i]` is the index of the approved
// step that repaired step i is (the same step, its write mark aside; -1 for a step the repair changed or added), from
// the longest common run of steps; `write[i]` is that approved step's own write mark. Never from the item: its own
// claims (evidence.proof) only label steps. The approval-by-email workflow, the desktop approval email and form.
const DESKTOP_REPAIR_BASE =
  (repaired) => (
    (approvedRow) => {
      if (!approvedRow) return null;
      const parse = (s) => { try { return JSON.parse(String(s)); } catch (e) { return undefined; } };
      const was = parse(approvedRow.steps);
      const now = repaired.steps;
      if (was === null || typeof was !== 'object' || !Array.isArray(was.steps)) return null;
      if (now === null || typeof now !== 'object' || !Array.isArray(now.steps)) return null;
      const canon = (v) => (
        Array.isArray(v)
          ? '[' + v.map(canon).join(',') + ']'
          : v !== null && typeof v === 'object'
          ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
          : JSON.stringify(v === undefined ? null : v)
      );
      const bare = (s) => canon(
        s !== null && typeof s === 'object'
          ? Object.fromEntries(Object.keys(s).filter((k) => k !== 'write').map((k) => [k, s[k]]))
          : s
      );
      const a = was.steps.map(bare);
      const b = now.steps.map(bare);
      const L = [];
      for (let i = a.length; i >= 0; i--) {
        L[i] = [];
        for (let j = b.length; j >= 0; j--) L[i][j] = i === a.length || j === b.length
          ? 0
          : a[i] === b[j]
          ? L[i + 1][j + 1] + 1
          : Math.max(L[i + 1][j], L[i][j + 1]);
      }
      const at = b.map(() => -1);
      let i = 0;
      let j = 0;
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { at[j] = i; i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
      }
      return {
        version: approvedRow.version,
        at,
        write: at.map((k) => k >= 0 && was.steps[k] !== null && typeof was.steps[k] === 'object' && was.steps[k].write === true),
        bare: (doc) => JSON.stringify(
          Object.assign({}, doc, { steps: doc.steps.map((s) => JSON.parse(bare(s))) })
        ),
        was
      };
    }
  )(
    typeof repaired.baseVersion !== 'number' || !$('The approved version').isExecuted || !$('Check the approved version').isExecuted
      ? undefined
      : (
        (storedRows, signatureChecks) => storedRows.filter(
          (stored, at) => stored.name === repaired.name
            && stored.version === repaired.baseVersion
            && stored.status === 'active'
            && typeof stored.steps === 'string'
            && stored.steps !== ''
            && typeof stored.signature === 'string'
            && stored.signature !== ''
            && typeof stored.approvedBy === 'string'
            && stored.approvedBy !== ''
            && signatureChecks.length === storedRows.length
            && ((check) => Boolean(check && check.approvedVersion && check.approvedVersion.signatureFits === true))(signatureChecks[at])
        )[0]
      )(
        $('The approved version').all().map((found) => found.json),
        $('Check the approved version').all().map((checked) => checked.json)
      )
  );

// A desktop Repaired steps item's proof (an AI repair's evidence.proof, the run's own report of it), or null for an
// import's item. The approval-by-email workflow, the desktop approval email and form.
const DESKTOP_PROOF =
  (repaired) => (
    repaired.evidence !== null && typeof repaired.evidence === 'object'
      && repaired.evidence.proof !== null && typeof repaired.evidence.proof === 'object'
      && typeof repaired.baseVersion === 'number'
      ? repaired.evidence.proof
      : null
  );

// The version in use under the item's name (the highest active row The active version found), or null when none is
// active. The approval-by-email workflow, the desktop approval email.
const DESKTOP_IN_USE =
  (
    (versions) => (versions.length ? Math.max(...versions) : null)
  )(
    $('The active version').isExecuted
      ? $('The active version').all().map((found) => Number(found.json.version)).filter((v) => Number.isInteger(v))
      : []
  );

// A name or an address as one line of plain text in a mail to the approvers: line breaks become spaces, and a
// zero-width space after each "." and ":" keeps mail programs from making a link of it. The approval-by-email workflow,
// Email signed steps; the import form, Notify approvers.
const PLAIN_LINE =
  (s) =>
    String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[.:]/g, (c) => c + '\u200b');

// A bot's name in a message the agent passes on to a person: one line, without control characters, double quotes and
// angle brackets replaced, at most 80 characters. The coding agent access workflow.
const BOT_NAME =
  (s) =>
    ((a) => (a.length > 80 ? a.slice(0, 79).join('') + '…' : a.join('')))(
      Array.from(
        String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().replace(/"/g, "'").replace(/</g, '‹').replace(/>/g, '›')
      )
    );

// Whether a row of playwright_steps is an approval that waits: pending, and not past its expiresAt (the
// approval-by-email workflow sets it when it asks; a row without one counts as waiting). The coding agent access
// workflow.
const WAITING_ROW =
  (x) => x.status === 'pending' && !(Date.parse(String(x.expiresAt ?? '')) <= $now.toMillis());

// The answer of an action that worked, as every command of npx n8n-nodes-rpa gives it (setup/envelope.mts): the
// command and its data. The coding agent access workflow.
const ENVELOPE_OK(cmd, result) =
  { ok: true, command: cmd, data: result };

// The answer of an action that failed: the command and its error, { code, message, fix, decidedBy }. The coding agent
// access workflow.
const ENVELOPE_ERROR(cmd, problem) =
  { ok: false, command: cmd, error: problem };

// The versions of a bot's rows that wait for the approver (WAITING_ROW). The coding agent access workflow.
const WAITING_VERSIONS(rows) =
  rows.filter(WAITING_ROW).map((x) => Number(x.version));

// The highest version any of a bot's rows has, whatever its status, or 0. The coding agent access workflow.
const HIGHEST_VERSION(rows) =
  Math.max(0, ...rows.map((x) => Number(x.version)).filter((v) => Number.isInteger(v)));
