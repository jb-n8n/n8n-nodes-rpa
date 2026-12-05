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
// { steps, changed, unchanged, compared, pairs }: compared is the line the review page shows (unchanged, cannot be
// compared, or which steps and which other signed fields changed, step by step, spacing and key order aside); pairs
// lists each step that line counts as removed, added or changed, as [its index in the approved steps or null, its index
// in the steps typed or null] (from 0), removed ones first, then added, then changed, as the line names them. The import
// form, Compared with the approved version and Compared with the running version; the approval-by-email workflow.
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
        ? '{' + Object.entries(v).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map((e) => JSON.stringify(e[0]) + ':' + canon(e[1])).join(',') + '}'
        : JSON.stringify(v === undefined ? null : v)
    );
    const was = asDoc(parse(bot.steps));
    const now = asDoc(parse(typed));
    const out = (compared, unchanged, pairs) => ({ steps: typed, changed: true, unchanged, compared, pairs: pairs ?? [] });
    // The engine's depth limit and sentence, before canon would overflow the stack (n8n's expressions swallow a throw).
    // Sign Steps refuses such a document too: nothing is signed.
    const deep = (v, d) => v !== null && typeof v === 'object' && (d > 64 || Object.entries(v).some((e) => deep(e[1], d + 1)));
    if (deep(parse(bot.steps), 1) || deep(parse(typed), 1)) return out(who + 'A step document may nest objects and lists at most 64 levels deep.', false);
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
    // Document keys are read with Object.entries and Maps, never as was[key]: n8n's expression sandbox refuses a computed
    // read of a key such as constructor or caller, which would break this line for a document that has one. A Map is
    // listed with [...map] (its .keys() gives nothing in that sandbox).
    const wasTop = new Map(Object.entries(was));
    const nowTop = new Map(Object.entries(now));
    const others = [...new Set([...wasTop].concat([...nowTop]).map((e) => e[0]))].filter(
      (k) => !['name', 'version', 'steps', 'signature', 'approvedBy'].includes(k)
        && canon(wasTop.get(k)) !== canon(nowTop.get(k))
    ).sort().map((k) => (labels.find((p) => p[0] === k) || [k, 'the field ' + k])[1]);
    if (steps.length === 0 && others.length === 0) return out(
      who + 'unchanged from the approved version ' + n + '.', true
    );
    // Every value of a step by its path (the path as JSON text), as a Map, or null when the step is over the limits: at
    // most LEAVES values, DEPTH levels, and ROOM characters of paths and text (a key or a string of the document counts
    // by its length before it is copied, so a step cannot make this read or build more than that). The key text of a
    // document is never used to read a value (no v[key]).
    const LEAVES = 2000;
    const DEPTH = 64;
    const STEP_CHARS = 262144;
    const leaves = (st, room) => {
      const acc = new Map();
      let used = 0;
      let ok = true;
      const walk = (v, path, plen, d) => {
        if (!ok) return;
        if (d > DEPTH) { ok = false; return; }
        if (Array.isArray(v) && v.length) {
          for (let k = 0; k < v.length && ok; k++) walk(v[k], path.concat([k]), plen + 3, d + 1);
        } else if (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) {
          const es = Object.entries(v);
          for (let k = 0; k < es.length && ok; k++) {
            if (plen + es[k][0].length > room) { ok = false; return; }
            walk(es[k][1], path.concat([es[k][0]]), plen + es[k][0].length + 4, d + 1);
          }
        } else {
          used += plen + (typeof v === 'string' ? v.length : 1);
          if (acc.size >= LEAVES || used > room) { ok = false; return; }
          acc.set(JSON.stringify(path), v);
        }
      };
      walk(st, [], 0, 0);
      return ok ? { vals: acc, chars: used } : null;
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
            : cut(k ?? 'value')
        )
      )(keys[keys.length - 1], keys[keys.length - 2])
    )(path.filter((x) => typeof x === 'string'));
    const fields = (x, y) => (
      (a1, b1) => (
        a1 === null || b1 === null
          ? 'several fields'
          : (
            (p, q) => (
              (keys) => (
                keys.length > 3
                  ? 'several fields'
                  : keys.length === 0
                  ? 'changed'
                  : keys.map((k) => word(JSON.parse(k)) + ' ' + show(p.get(k)) + ' → ' + show(q.get(k))).join(', ')
              )
            )(
              [...new Set([...p].concat([...q]).map((e) => e[0]))].filter(
                (k) => !p.has(k) || !q.has(k) || canon(p.get(k)) !== canon(q.get(k))
              )
            )
          )(a1.vals, b1.vals)
      )
    )(leaves(x, STEP_CHARS), leaves(y, STEP_CHARS));
    const numbers = (list) => (list.length === 1 ? 'step ' : 'steps ') + list.join(', ');
    const counts = b.length === a.length
      ? ''
      : ' ' + b.length + ' steps now, ' + a.length + ' in the approved version.';
    const tail = (parts, pairs) =>
      out(
        who
          + 'changed from the approved version '
          + n
          + ': '
          + parts.concat(others.length ? [others.join(', ')] : []).join('; ')
          + '.'
          + counts,
        false,
        pairs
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
      ),
      steps.map((s) => (s > a.length ? [null, s - 1] : s > b.length ? [s - 1, null] : [s - 1, s - 1]))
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
    // Steps that are in a gap on one side only are plainly removed or added. Where both sides have leftovers, the
    // steps are lined up by what they do, in three passes inside the gap (see align): the strong pairs first (the same
    // verb and more than half of the fields equal), then, between them, the same verb with any fields shared, then, in
    // what is still unpaired on both sides, by position (a step replaced in place by another kind of step reads as a
    // change with its fields). The work is bounded, since a steps document is typed or imported and is not trusted to
    // be small: at most CELLS pairs of leftover steps in all (the engine allows 200 steps, so 200 against 200), at most
    // WORK field comparisons, a step of at most LEAVES values, DEPTH levels and STEP_CHARS characters (the largest step
    // the schema bounds, a desktop step with three locators of six targets of 20 conditions, has 1,896 values), and
    // TOTAL_CHARS characters of paths and text in all. A gap that is over any of these is paired by position as a
    // whole, and the line says so (the other gaps are lined up as usual). Each step's values are read once, and each
    // pair is compared once, in one cache for the three passes.
    const CELLS = 40000;
    const WORK = 10000000;
    const TOTAL_CHARS = 8000000;
    const verbs = [
      'goto', 'signIn', 'click', 'fill', 'select', 'check', 'clickAll', 'waitFor', 'paginate', 'extract', 'submit',
      'download', 'popup', 'detect', 'screenshot', 'pdf', 'read', 'extractTable', 'press', 'hover',
      'doubleClick', 'key', 'expectFile', 'readTable'
    ];
    const kindOf = (st) => (
      st !== null && typeof st === 'object' ? Object.entries(st).map((e) => e[0]).filter((k) => verbs.includes(k)) : []
    );
    // The same kind of step: a verb in common (waitFor can also ride along on another step), or no verb on either.
    const alike = (k, l) => (k.length === 0 && l.length === 0) || k.some((v) => l.includes(v));
    const valuesWas = new Map();
    const valuesNow = new Map();
    const valuesOf = (st, at, cache, room) => {
      if (!cache.has(at)) {
        const found = leaves(st, Math.min(STEP_CHARS, room));
        cache.set(
          at,
          found === null
            ? null
            : { chars: found.chars, size: found.vals.size, vals: new Map([...found.vals].map((e) => [e[0], canon(e[1])])) }
        );
      }
      return cache.get(at);
    };
    const sharedAt = new Map();
    // How many values (by path and value) steps r (was) and s (now) share; each pair once.
    const shared = (r, s) => {
      const key = r + ',' + s;
      if (!sharedAt.has(key)) {
        const p = valuesWas.get(r).vals;
        const q = valuesNow.get(s).vals;
        sharedAt.set(key, [...p].filter((e) => q.has(e[0]) && q.get(e[0]) === e[1]).length);
      }
      return sharedAt.get(key);
    };
    const similar = (r, s) => alike(kindOf(was.steps[r]), kindOf(now.steps[s]));
    // Pairs of w[i] and v[j], in order on both sides, with the most weight in all: weight(r, s) is -1 for a pair that is
    // not allowed. Ties keep the earlier pair.
    const align = (w, v, weight) => {
      const M = [];
      for (let x = w.length; x >= 0; x--) {
        M[x] = [];
        for (let y = v.length; y >= 0; y--) {
          M[x][y] = x === w.length || y === v.length
            ? 0
            : Math.max(M[x + 1][y], M[x][y + 1], weight(w[x], v[y]) < 0 ? 0 : M[x + 1][y + 1] + weight(w[x], v[y]));
        }
      }
      const out = [];
      let x = 0;
      let y = 0;
      while (x < w.length && y < v.length) {
        if (weight(w[x], v[y]) >= 0 && M[x][y] === M[x + 1][y + 1] + weight(w[x], v[y]) && M[x][y] > 0) {
          out.push([x, y]); x++; y++;
        } else if (M[x][y] === M[x + 1][y]) x++; else y++;
      }
      return out;
    };
    // The steps between the pairs, and before the first and after the last: [steps of w, steps of v] for each run.
    const runs = (w, v, prs) => {
      const out = [];
      let x = 0;
      let y = 0;
      prs.concat([[w.length, v.length]]).forEach((q) => { out.push([w.slice(x, q[0]), v.slice(y, q[1])]); x = q[0] + 1; y = q[1] + 1; });
      return out;
    };
    const changed = [];
    const gone = [];
    const added = [];
    let byPosition = false;
    const inPlace = (w, v) => {
      const k = Math.min(w.length, v.length);
      for (let x = 0; x < k; x++) changed.push([w[x], v[x]]);
      w.slice(k).forEach((r) => gone.push(r));
      v.slice(k).forEach((q) => added.push(q));
    };
    let cellsUsed = 0;
    let workUsed = 0;
    let charsUsed = 0;
    gaps.forEach(
      (g) => {
        const w = g[0].filter((r) => !usedWas.has(r));
        const v = g[1].filter((q) => !usedNow.has(q));
        if (w.length === 0 || v.length === 0) { inPlace(w, v); return; }
        // Read the steps of this gap, once each, while the budgets hold.
        let within = cellsUsed + w.length * v.length <= CELLS;
        if (within) w.forEach((r) => { if (within) { const f = valuesOf(was.steps[r], r, valuesWas, TOTAL_CHARS - charsUsed); within = f !== null; if (f !== null && !f.counted) { f.counted = true; charsUsed += f.chars; } } });
        if (within) v.forEach((q) => { if (within) { const f = valuesOf(now.steps[q], q, valuesNow, TOTAL_CHARS - charsUsed); within = f !== null; if (f !== null && !f.counted) { f.counted = true; charsUsed += f.chars; } } });
        const work = within ? w.reduce((m, r) => m + valuesWas.get(r).size, 0) * v.length : 0;
        if (!within || workUsed + work > WORK) { byPosition = true; inPlace(w, v); return; }
        cellsUsed += w.length * v.length;
        workUsed += work;
        const big = (r, q) => Math.max(valuesWas.get(r).size, valuesNow.get(q).size);
        const strong = (r, q) => (similar(r, q) && shared(r, q) * 2 > big(r, q) ? 1 + shared(r, q) : -1);
        const weak = (r, q) => (similar(r, q) ? 1 + shared(r, q) : -1);
        const first = align(w, v, strong);
        runs(w, v, first).forEach(
          (run, n) => {
            if (n > 0) changed.push([w[first[n - 1][0]], v[first[n - 1][1]]]);
            const second = align(run[0], run[1], weak);
            runs(run[0], run[1], second).forEach(
              (rest, m) => {
                if (m > 0) changed.push([run[0][second[m - 1][0]], run[1][second[m - 1][1]]]);
                inPlace(rest[0], rest[1]);
              }
            );
          }
        );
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
          : [],
        byPosition
          ? ['some steps were compared in place, because there are too many steps or fields to line them up: after a step added or taken out, the steps after it there read as changed']
          : []
      ),
      gone.map((r) => [r, null]).concat(added.map((q) => [null, q]), changed)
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

// Each step a comparison found removed, added or changed (the pairs of COMPARE_STEPS), as it was in the approved version
// and as it is now, as lines of plain text (escaped where they are shown), in the order of the steps now (a removed step
// at the place it had, before a step now at that place), so they read top to bottom beside the step list. was[r]: the
// approved version's own words for its step r, which Check the approved version builds from the stored row whose
// signature fits (its stepTexts), never from the item; now[s]: the words the email's step list uses for step s. At most
// 10 steps, each text on one line and at most 400 characters; a last line says how many were not shown. When a text is
// missing (an item or a check without them), one line says that the approved version's words cannot be shown. The
// approval-by-email workflow, both approval emails and both review pages.
const STEPS_BEFORE_AND_NOW =
  (pairs, was, now) => (
    (line, has) => (
      !Array.isArray(pairs) || pairs.length === 0
        ? []
        : !pairs.every((p) => (p[0] === null || has(was, p[0])) && (p[1] === null || has(now, p[1])))
        ? ['The approved version\'s words for these steps cannot be shown here: read every step.']
        : pairs.slice().sort(
          (x, y) => ((x[1] === null ? x[0] : x[1]) - (y[1] === null ? y[0] : y[1])) || ((x[1] === null ? 0 : 1) - (y[1] === null ? 0 : 1))
        ).slice(0, 10).flatMap(
          (p) => (
            p[1] === null
              ? ['Step ' + (p[0] + 1) + ' (removed) was: ' + line(was[p[0]])]
              : p[0] === null
              ? ['Step ' + (p[1] + 1) + ' (added) is now: ' + line(now[p[1]])]
              : [
                'Step ' + (p[0] + 1) + ' was: ' + line(was[p[0]]),
                'Step ' + (p[0] + 1) + (p[0] === p[1] ? ' is now: ' : ' is now step ' + (p[1] + 1) + ': ') + line(now[p[1]])
              ]
          )
        ).concat(
          pairs.length > 10
            ? ['Before and after are shown for the first 10 of these ' + pairs.length + ' steps; the other ' + (pairs.length - 10) + ' are not shown here: read every step.']
            : []
        )
    )
  )(
    (t) => (
      (c) => (c.length > 400 ? c.slice(0, 400).join('') + '…' : c.join(''))
    )(Array.from(String(t).replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim())),
    (list, k) => Array.isArray(list) && Number.isInteger(k) && k >= 0 && k < list.length && typeof list[k] === 'string'
  );

// A line of plain text for the review page above an approval form (its description, which n8n shows as HTML and in
// which it makes a line break of a backslash before n and of <br>): HTML-escaped, a line break a space and a backslash
// before n a full-width one, so that no text from the steps or the name starts a line of its own. The approval-by-email
// workflow, both review pages.
const FORM_LINE =
  (s) =>
    String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\\(?=n)/g, '\uff3c').replace(
      /[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
    );

// A Repaired steps item compared with the version it repairs, or '' when there is none to compare with: a first
// version, or no row of that name and version that was approved (active or superseded, with a signature and Approved
// By) and whose signature fits (Check the approved version, Check Only, the check a run makes). Never a row nothing
// verified: an edited, pending, rejected or added row is not compared with. Otherwise the lines to show, as plain text:
// the comparison (COMPARE_STEPS, the import review page's words), then each step it names as it was and as it is now
// (STEPS_BEFORE_AND_NOW): before, in the words Check the approved version built from that same row (stepTexts); now, in
// the item's own sentences (reviewSteps, which Sign Steps builds again before it signs). The approval-by-email
// workflow, Email repaired steps and Ask for approval (its email and its review page). No optional chaining on an
// indexed value (`list[n]?.field`): in n8n 2.45, in the same expression as COMPARE_STEPS, it gave undefined, so the
// comparison was never shown (seen live; the same text in plain JavaScript showed it).
const COMPARED_WITH_BASE =
  (repaired) => (
    (approved) => (
      approved
        ? (
          (c) => [c.compared].concat(
            (STEPS_BEFORE_AND_NOW)(
              c.pairs,
              approved.check.approvedVersion.stepTexts,
              Array.isArray(repaired.reviewSteps)
                && repaired.steps !== null
                && typeof repaired.steps === 'object'
                && Array.isArray(repaired.steps.steps)
                && repaired.reviewSteps.length === repaired.steps.steps.length
                ? repaired.reviewSteps.map((x) => (x !== null && typeof x === 'object' ? x.text : undefined))
                : null
            )
          )
        )(
          (COMPARE_STEPS)(
            { found: true, name: repaired.name, version: approved.row.version, steps: approved.row.steps },
            JSON.stringify(repaired.steps)
          )
        )
        : ''
    )
  )(
    typeof repaired.baseVersion !== 'number' || !$('The approved version').isExecuted || !$('Check the approved version').isExecuted
      ? undefined
      : (
        (storedRows, signatureChecks) => (
          (row) => (row ? { row: row, check: signatureChecks[storedRows.indexOf(row)] } : undefined)
        )(storedRows.filter(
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
        )[0])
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

// Who a step's own description in the list of steps comes from, in the words before it: the chat model (ai: the step
// is labelled byAi, as every step the change list names as added or changed is), else for a repair (base: the item's
// baseVersion, a number) the approved version it started from, which the step was kept from and whose author no record
// names, else the author of the steps (an import). The approval-by-email workflow, Email repaired steps and Ask for
// approval.
const DESCRIBED_BY(ai, base) =
  (
    ai
      ? 'the AI describes it as: '
      : typeof base === 'number'
        ? 'as approved in version ' + base + ': '
        : 'the author calls it: '
  );

// The sentence Stop and Error ends a failed run with, from a run log row r (code, name, message, guidance), exactly as
// the workflow the import form hands over words it (import/workflow.ts STOP_MESSAGE). The scheduled bot example, Stop
// and Error.
const STOP_SENTENCE =
  (r) => 'The run failed: ' + (r.code || 'config_error') + ' on ' + (r.name || 'the steps') + '.' + (r.message ? ' ' + String(r.message).charAt(0).toUpperCase() + String(r.message).slice(1) + (/[.!?…]$/.test(String(r.message)) ? '' : '.') : '') + (r.guidance ? ' What to do: ' + r.guidance : '') + (r.message || r.guidance ? '' : ' Run steps in this execution has the message.');

// The versions of this feed's name as Get pending gives them: RPA: Approved steps asked for versions (the name, version,
// status and expiresAt of every row of the name, never its steps), less the one empty item it gives when there is none.
// The scheduled bot example, Run steps' AI Repair, Alert on failure and Stop and Error.
const FEED_VERSIONS =
  ($('Get pending').isExecuted ? $('Get pending').all().map((i) => i.json).filter((r) => r.status) : []);

// The version in use: the highest version of an active row of this feed's name, the one RPA: Approved steps gives Run
// steps (Steps From: An Approved Bot); 0 before the first approval. The scheduled bot example, as FEED_VERSIONS.
const VERSION_IN_USE =
  Math.max(0, ...FEED_VERSIONS.filter((r) => r.status === 'active').map((r) => Number(r.version) || 0));

// The steps of this feed's name that hold AI Repair, as sentences: the newest version that waits for approval (an
// unexpired pending row, as Run steps' AI Repair reads it), why AI Repair is off and how to approve it; and the newest
// version that was approved but could not be signed (a failed row newer than the version in use), why AI Repair is off
// and how to let it repair again, with the bot's name as Run steps → Bot Name holds it. '' when neither holds. The
// scheduled bot example, Alert on failure and Stop and Error.
const REPAIR_WAITING =
  (
    (rows, inUse) => (
      (waiting, failed) => [
        waiting.length
          ? 'Steps version '
            + Math.max(...waiting.map((r) => Number(r.version) || 0))
            + ' for '
            + $('Run steps').params.botName
            + ' are waiting for approval, so AI Repair is off until they are approved, rejected or expire.'
            + ' To approve them, open the approval email that RPA: Approve by email sent and click Approve; the next run uses them.'
          : '',
        failed.length
          ? 'Steps version '
            + Math.max(...failed.map((r) => Number(r.version) || 0))
            + ' for '
            + $('Run steps').params.botName
            + ' were approved but could not be signed (RPA: Approve by email mailed the approver why), so AI Repair is off: a new repair would fail the same way.'
            + ' Once the cause is fixed, delete that row (status failed) in playwright_steps, and the next run repairs again.'
          : ''
      ].filter((x) => x).join(' ')
    )(
      rows.filter((r) => r.status === 'pending' && DateTime.fromISO(r.expiresAt) > $now),
      rows.filter((r) => r.status === 'failed' && !(Number(r.version) <= inUse))
    )
  )(
    FEED_VERSIONS,
    VERSION_IN_USE
  );

// The approved version a desktop AI repair started from, lined up with the repaired steps, or null: only the ACTIVE row of
// that name and base version (the version in use), with a signature and Approved By, whose signature fits (Check the
// approved version, Check Only). A superseded base is never compared with and never pre-ticks: DESKTOP_IN_USE says so. `at[i]` is the index of the approved
// step that repaired step i is (the same step, its write mark aside; -1 for a step the repair changed or added), from
// the longest common run of steps; `write[i]` is that approved step's own write mark; `texts` the approved steps' words
// that Check the approved version built from that same row (its stepTexts: approvedCheck), for what a step was. Never
// from the item: its own claims (evidence.proof) label steps only when there is no such version. The approval-by-email
// workflow, the desktop approval email and form.
const DESKTOP_REPAIR_BASE =
  (repaired) => (
    (approvedRow, approvedCheck) => {
      if (!approvedRow) return null;
      const parse = (s) => { try { return JSON.parse(String(s)); } catch (e) { return undefined; } };
      const was = parse(approvedRow.steps);
      const now = repaired.steps;
      if (was === null || typeof was !== 'object' || !Array.isArray(was.steps)) return null;
      if (now === null || typeof now !== 'object' || !Array.isArray(now.steps)) return null;
      // The engine's depth limit, before canon would overflow the stack: no base (nothing compared, nothing ticked). Sign
      // Steps refuses such a document: "A step document may nest objects and lists at most 64 levels deep."
      const deep = (v, d) => v !== null && typeof v === 'object' && (d > 64 || Object.entries(v).some((e) => deep(e[1], d + 1)));
      if (deep(was, 1) || deep(now, 1)) return null;
      const canon = (v) => (
        Array.isArray(v)
          ? '[' + v.map(canon).join(',') + ']'
          : v !== null && typeof v === 'object'
          ? '{' + Object.entries(v).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map((e) => JSON.stringify(e[0]) + ':' + canon(e[1])).join(',') + '}'
          : JSON.stringify(v === undefined ? null : v)
      );
      const bare = (s) => canon(
        s !== null && typeof s === 'object'
          ? Object.fromEntries(Object.entries(s).filter((e) => e[0] !== 'write'))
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
        was,
        texts: approvedCheck.approvedVersion.stepTexts
      };
    }
  )(
    ...(typeof repaired.baseVersion !== 'number' || !$('The approved version').isExecuted || !$('Check the approved version').isExecuted
      ? []
      : (
        (storedRows, signatureChecks) => (
          (row) => (row ? [row, signatureChecks[storedRows.indexOf(row)]] : [])
        )(storedRows.filter(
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
        )[0])
      )(
        $('The approved version').all().map((found) => found.json),
        $('Check the approved version').all().map((checked) => checked.json)
      ))
  );

// The proof part of a desktop AI repair's evidence line (nodes/Playwright/format.ts desktopRepairEvidenceLine): what ran
// in a fresh start of the app and where it stopped, without the run's own list of the steps AI repair retargeted and
// added (from " The run reports that AI repair" on), which is replaced by the instruction to check every step and mark
// its writes. For the desktop approval email when it says what changed from the verified approved version
// (DESKTOP_REPAIR_BASE) instead: then no sentence of the run's report stands beside it. The " (as reported by the run)"
// after the app's name goes too: the email's labels say it, once each. A test builds the line with
// desktopRepairEvidenceLine and checks this cut, so a reworded line fails it.
const PROOF_PART =
  (line) => String(line ?? '')
    .replace(/^(Proven in a fresh start of .*?) \(as reported by the run\):/, '$1:')
    .replace(
      / The run reports that AI repair [\s\S]*$/,
      ' Check every step, and mark each step that saves, posts or submits as a write.'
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

// The approver's two choices about AI, signed into a key-pair approval (Sign Steps AI Repair and Pictures): each a tick
// box whose one option says in plain words what it allows. AI Repair starts ticked and Pictures does not, as the
// node's defaults. No comma in either: a form's defaultValue lists ticked options separated by commas. The import
// form's Review and approve, and the two approval forms of RPA: Approve by email.
const AI_REPAIR_OPTION =
  'Allowed. When a step no longer finds what it needs a chat model may propose changed steps; they run only after a person approves them';
const PICTURES_OPTION =
  'Allowed. An AI repair may send screenshots of the app windows to the chat model with secrets covered; browser steps never send any';

// The step editor (the Step editor node of the import form serves the page): a link that opens the steps docText in
// it, in the link's fragment, which a browser never sends to n8n; listLabel names a step list ('' for none). The address
// is the form's own, from the waiting page's (Change or sign again and Review and approve are such pages), with the
// node's path. Without a path (a copy imported with n8n's command line or API and never opened in its editor) a line
// says how to get one; past 512 KiB in the link, the page is linked without the steps, to paste them in. The import
// form's Review and approve and Change or sign again.
const EDITOR_LINK(docText, listLabel) =
  (
    (path, waiting, e) => (
      path === '' || !waiting.includes('/form-waiting/')
        ? '<p><em>To get the step editor link here, open the Step editor node of this workflow in n8n once and save the workflow, or run npx n8n-nodes-rpa setup.</em></p>'
        : (
          (address, fragment) => (
            fragment.length > 524288
              ? '<p><em>These steps are too large for a link: open <a href="' + e(address) + '" target="_blank" rel="noopener noreferrer">the step editor</a> and paste them there. They are on the output of Import steps in this run\'s execution in n8n.</em></p>'
              : '<p><a href="' + e(address + '#steps=' + fragment) + '" target="_blank" rel="noopener noreferrer">'
                + (listLabel === '' ? 'Open these steps in the step editor' : 'Open ' + e(listLabel) + ' in the step editor')
                + '</a>: a page of this n8n where you correct, remove or move steps and see at once whether they are valid. It runs no step, signs nothing and sends nothing anywhere; the steps travel in the link and never reach n8n.</p>'
          )
        )(waiting.split('/form-waiting/')[0] + '/webhook/' + encodeURI(path), encodeURIComponent(docText))
    )
  )(String($('Step editor').params.path ?? '').trim().replace(/^\/+|\/+$/g, ''), String($execution.resumeFormUrl ?? ''), ESCAPE_HTML);

// Whether the review page takes edited steps (the box "Edited steps (JSON)" and the choice EDITED_STEPS_OPTION): for a
// new import of one step list. Several lists, and a change of an approved bot, keep their own ways (reject and upload
// again; Change the steps as JSON). The import form's Review and approve.
const EDITS_ON_PAGE(stepLists) =
  (stepLists.length === 1 && !$('The bot to change').isExecuted);
const EDITED_STEPS_OPTION =
  'Check the edited steps instead';
