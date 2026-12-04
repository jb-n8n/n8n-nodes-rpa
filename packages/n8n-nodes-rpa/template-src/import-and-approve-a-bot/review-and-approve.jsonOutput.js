// Template: import-and-approve-a-bot.json
// Node: Review and approve
// Parameter: jsonOutput
//
// The review page's fields, as JSON for the form: the comparison line at the top, the Site Login the steps are signed
// for, and a warning when the approved version's signature does not fit; then for each step list its flags, what the
// import left out, the numbered steps, the write steps to tick (desktop), the requests to allow and the optional groups
// (browser), the AI choices (AI Repair ticked, Pictures not, as the node's defaults) and the decision.
// SIGN_STEPS_JSON, APPROVED_OF_LIST, AI_REPAIR_OPTION and PICTURES_OPTION are in snippets.js. Last, the step editor's
// block (EDITOR_LINK, EDITS_ON_PAGE and EDITED_STEPS_OPTION, also in snippets.js).

={{
  JSON.stringify(
    (
      (fit, told) => (
        (c, k, lists, e) => [{
          fieldType: 'html',
          html: (
            c
              ? '<p><b>'
                + e(
                  lists.some((l) => l.steps?.surface === 'desktop')
                    && $('Compared with the approved version').first().json.unchanged === true
                    ? told(c).split(': unchanged from the approved version ').join(': the steps are unchanged from the approved version ')
                      + ' Which of them save, send or submit is what you tick below.'
                    : told(c)
                      + (
                        lists.some((l) => l.steps?.surface === 'desktop')
                          && /"write"\s*:\s*true/.test(
                            String($('The bot to change').first().json.steps ?? '')
                              + JSON.stringify(lists.map((l) => l.steps ?? null))
                          )
                          ? ' Which steps are writes is not compared: it is chosen again on this page.'
                          : ''
                      )
                )
                + '</b></p>'
              : ''
          )
            + (
              (browser, desktop, signsIn) => '<p>'
                + (
                  browser
                    ? (
                      k.siteLogin
                        ? (
                          signsIn
                            ? 'Signs for the Site Login named "<b>' + e(k.siteLogin) + '</b>".'
                            : 'These steps do not sign in, and are signed for the Site Login named "<b>'
                              + e(k.siteLogin)
                              + '</b>" all the same.'
                        )
                          + ' The workflow that runs the bot must use this Site Login.'
                        : 'Signs for no RPA Site Login. The workflow that runs the bot must have none.'
                    )
                      + (
                        desktop
                          ? ' Desktop steps are signed for the app they start, without a Site Login.'
                          : ''
                      )
                    : 'Desktop steps are signed for the app they start, without a Site Login.'
                )
                + '</p>'
            )(
              lists.some((l) => l.steps?.surface !== 'desktop'),
              lists.some((l) => l.steps?.surface === 'desktop'),
              lists.some(
                (l) => l.steps?.surface !== 'desktop'
                  && Array.isArray(l.steps?.steps)
                  && l.steps.steps.some((s) => s && s.signIn)
              )
            )
            + (
              fit
                ? '<p><strong>'
                  + fit
                  + ' This page cannot tell which. '
                  + (
                    k.approvedVersion.desktop
                      ? 'Read'
                      : 'If the bot was approved on the import form of '
                        + (k.siteLogin ? 'another' : 'a')
                        + ' Site Login, change it on that form: approved here, it would run only '
                        + (
                          k.siteLogin
                            ? 'with the Site Login "' + e(k.siteLogin) + '"'
                            : 'without a Site Login'
                        )
                        + '. Otherwise read'
                  )
                  + ' every step before you approve: approving signs the steps shown here with this form\'s key, which is the way back after a new signing key.</strong></p>'
                : ''
            )
        }]
      )(
        $('Compared with the approved version').isExecuted
          ? $('Compared with the approved version').first().json.compared
          : '',
        // Sign steps' check: of the first stored row that does not fit, else of the version that runs now (as for fit).
        ($('Sign steps').isExecuted ? $('Sign steps').all().map((i) => i.json) : []).find(
          (j) => j.checkOnly === true && Boolean(j.approvedVersion) && j.approvedVersion.signatureFits === false
        )
          ?? (SIGN_STEPS_JSON),
        $('Import steps').all(1).map((i) => i.json),
        ESCAPE_HTML_CH
      ).concat(
        (
          (lists, e, list, detail, label, details, approvedOf, markNote, same) =>
            lists.flatMap(
              (l, k) => (
                (desktop, writes, who) => [{
                  fieldType: 'html',
                  html: (
                    lists.length > 1
                      ? '<h3>'
                        + (k + 1)
                        + ' of '
                        + lists.length
                        + ': '
                        + e(l.name)
                        + ', version '
                        + e(l.version)
                        + ((r) => (r ? ', replacing version ' + e(r.version) : ''))(
                          ($('What it replaces').isExecuted ? $('What it replaces').first().json.running : []).find(
                            (r) => r.name === l.name
                          )
                        )
                        + '</h3>'
                      : ''
                  )
                    + ((x) => (x ? '<p><b>' + e(told(x.compared, l.name)) + '</b></p>' : ''))(
                      (
                        $('Compared with the running version').isExecuted
                          ? $('Compared with the running version').first().json.lists ?? []
                          : []
                      ).find((x) => x.name === l.name)
                    )
                    + list(l, e)
                    + (
                      details
                        ? '<h4>Details of every step (how each one finds its control)</h4>' + detail(l, 1, e)
                        : '<p><em>How each step finds its control is in this run\'s execution in n8n (the Import steps node\'s output), and in the approval email when approval is by email.</em></p>'
                    )
                }].concat(
                  writes.length
                    ? [{
                      fieldLabel: who + 'Which of these steps save, send or submit?',
                      fieldName: 'writes_' + k,
                      fieldType: 'checkbox',
                      fieldOptions: { values: writes.map((c) => ({ option: label(c) })) },
                      defaultValue: (
                        (was, now) =>
                          writes.filter(
                            (c) => (
                              was
                                && was[c.step - 1]
                                && now[c.step - 1]
                                && same(was[c.step - 1], now[c.step - 1])
                                ? was[c.step - 1].write === true
                                : !c.signsIn && c.marked !== true
                            )
                          ).map(label).join(',')
                      )(approvedOf(l), (Array.isArray(l.steps?.steps) ? l.steps.steps : []))
                    }]
                    : [],
                  desktop
                    ? [
                      {
                        fieldType: 'html',
                        html: '<p><em>'
                          + e(
                            markNote(l)
                              + (
                                // Steps the steps given marked as writes that the rule does not flag, when no verified
                                // approved version says what they were: this page cannot check such a mark.
                                (m) => (
                                  m.length === 0
                                    ? ''
                                    : (m.length === 1 ? 'Step ' + m[0] + ' is' : 'Steps ' + m.slice(0, -1).join(', ') + ' and ' + m[m.length - 1] + ' are')
                                      + ' marked as a write in the steps given, which this page cannot check: '
                                      + (m.length === 1 ? 'it starts unticked, so tick it again if it saves' : 'they start unticked, so tick them again if they save')
                                      + ', sends or submits. '
                                )
                              )(
                                (
                                  (was) => (was ? [] : writes.filter((c) => c.marked === true).map((c) => c.step))
                                )(approvedOf(l))
                              )
                              + (
                                (moved) => (
                                  moved.length === 0
                                    ? ''
                                    : moved.length === 1
                                    ? 'Step '
                                      + moved[0]
                                      + ' changed since the approved version, so whether it may save or send starts from the rule: check it. '
                                    : 'Steps '
                                      + moved.slice(0, -1).join(', ')
                                      + ' and '
                                      + moved[moved.length - 1]
                                      + ' changed since the approved version, so whether they may save or send starts from the rule: check them. '
                                )
                              )(
                                (
                                  (was, now) => (
                                    was
                                      ? was.map(
                                        (x, i) => (
                                          x
                                            && now[i]
                                            && !same(x, now[i])
                                            && ((c) => (c ? !c.signsIn && c.marked !== true : false))(
                                              writes.find((c) => c.step === i + 1)
                                            ) !== (x.write === true)
                                            ? i + 1
                                            : 0
                                        )
                                      ).filter((i) => i)
                                      : []
                                  )
                                )(approvedOf(l), (Array.isArray(l.steps?.steps) ? l.steps.steps : []))
                              )
                          )
                          + (writes.length ? 'Ticked steps are' : 'The steps you list here are')
                          + ' allowed to save or send. '
                          + (
                            writes.length
                              ? 'Allow this app… in the recorder protects the ticked buttons it recorded that have an id of their own, not the standard buttons of Windows dialogs (such as Save in a Save As dialog, OK or Yes), so leave such a step ticked: an unticked step is stopped when it presses a protected button, or a key other than Tab, arrows, Home, End, PageUp, PageDown or Escape in a window that holds one. While the policy of the app protects no button, nothing is stopped.'
                              : 'Any other step is stopped when it uses a button or key your administrator protected on the bot machine. While none is protected, nothing is stopped.'
                          )
                          + '</em></p>'
                      },
                      Object.assign(
                        {
                          fieldLabel: who
                            + (
                              writes.length
                                ? 'Any other step that saves, sends or submits (its number, optional)'
                                : 'Steps that save, send or submit (their numbers, optional)'
                            ),
                          fieldName: 'moreWrites_' + k,
                          fieldType: 'text',
                          placeholder: 'for example 7, 9'
                        },
                        (
                          (was, now) => ((n) => (n ? { defaultValue: n } : {}))(
                            was
                              ? was.map(
                                (s, i) => (
                                  s
                                    && s.write === true
                                    && !writes.some((c) => c.step === i + 1)
                                    && now[i]
                                    && same(s, now[i])
                                    ? i + 1
                                    : 0
                                )
                              ).filter((x) => x).join(', ')
                              : ''
                          )
                        )(approvedOf(l), (Array.isArray(l.steps?.steps) ? l.steps.steps : []))
                      )
                    ]
                    : [],
                  desktop
                    ? []
                    : (
                      // Browser steps: the requests the test run blocked, to tick, and the approver's other requests and
                      // optional groups. Ticks and boxes start from the approved version only when its signature fits
                      // (approvedOf) and the step is unchanged (same, which leaves allow, runIf and write aside); the
                      // stored version's other choices are named above the boxes.
                      (found, was, now) => (
                        (ok, kept) => [{
                          fieldType: 'html',
                          html: (
                            found.length
                              ? '<p><b>Requests these steps send that the test run blocked</b> (it never sends one). '
                                + 'A ticked request may be sent by its own step only, by its method, host and path as written (its query is not checked), at most 3 times each time the step runs. '
                                + 'A signed run stops at each one you leave unticked.'
                                + (
                                  Number(l.evidence?.blockedMore ?? 0) > 0
                                    ? ' The test run blocked ' + e(l.evidence.blockedMore) + ' more, not listed here.'
                                    : ''
                                )
                                + found.filter((f) => !f.allowable).map(
                                  (f) => '<br>' + e(f.label) + ': ' + e(f.why) + '.'
                                ).join('')
                                + '</p>'
                              : ''
                          )
                            + '<p><em>Optional groups: write each group as first-last variable, one per line, for example 9-14 exportSales. '
                            + 'Steps 9 to 14 then run only when the run variable exportSales is true (set it to true or false in Run steps, Options, Variables; with no value they are skipped). '
                            + 'The import ran every step: a run that skips a group was not tried, and the step after a skipped group goes on from the page the step before the group left. '
                            + 'A group may not hold a check (a wait, a detect or an expected page) when a later step sends a form or an allowed request. '
                            + (
                              // The stored version's groups and allowed requests that do not start filled in below: all
                              // of them when its signature does not fit (never taken from an unverified row), else those
                              // of steps that changed. Written as the boxes take them, so they can be typed again.
                              (stored) => (
                                (left) => (was ? 'The boxes start as the approved version had them, for the steps that did not change. ' : '')
                                  + (
                                    left.length
                                      ? (
                                        was
                                          ? 'Not filled in from the approved version, because their steps changed: '
                                          : 'Not filled in: the stored version had these, but its signature '
                                            + (
                                              (SIGN_STEPS_JSON).approvedVersion?.signatureFits === false
                                                ? 'does not fit this form'
                                                : 'could not be checked'
                                            )
                                            + ', so they are not taken from it: '
                                      )
                                        + e(left.join('; '))
                                        + '. Type them again below if they still apply, or the new version runs without them. '
                                      : ''
                                  )
                              )(
                                stored.map((x, i) => i).filter(
                                  (i) => stored[i] && typeof stored[i].runIf === 'string'
                                    && (i === 0 || !stored[i - 1] || stored[i - 1].runIf !== stored[i].runIf)
                                ).map(
                                  (i) => (
                                    (to) => (
                                      was && Array.from({ length: to - i }, (x, j) => i + j + 1).every((n) => kept(n))
                                        ? ''
                                        : 'optional group ' + (i + 1) + '-' + to + ' ' + stored[i].runIf
                                    )
                                  )(
                                    stored.findIndex((x, j) => j > i && (!x || x.runIf !== stored[i].runIf)) === -1
                                      ? stored.length
                                      : stored.findIndex((x, j) => j > i && (!x || x.runIf !== stored[i].runIf))
                                  )
                                ).concat(
                                  stored.flatMap(
                                    (x, i) => (
                                      was && kept(i + 1)
                                        ? []
                                        : [].concat((x && x.allow) || []).filter((a) => a).map(
                                          (a) => 'allowed request ' + (i + 1) + ' ' + a.method + ' ' + a.host + a.path
                                        )
                                    )
                                  )
                                ).filter((x) => x)
                              )
                            )(
                              (
                                (r) => {
                                  if (!r) return [];
                                  try {
                                    const d = JSON.parse(String(r.steps));
                                    return Array.isArray(d) ? d : d && Array.isArray(d.steps) ? d.steps : [];
                                  } catch (x) { return []; }
                                }
                              )(APPROVED_OF_LIST)
                            )
                            + '</em></p>'
                        }].concat(
                          ok.length
                            ? [{
                              fieldLabel: who + 'Requests to allow',
                              fieldName: 'allow_' + k,
                              fieldType: 'checkbox',
                              fieldOptions: { values: ok.map((f) => ({ option: f.label })) },
                              defaultValue: ok.filter(
                                (f) => kept(f.step)
                                  && [].concat(was[f.step - 1].allow ?? []).some(
                                    (a) => a && a.method === f.method && a.host === f.host && a.path === f.path
                                  )
                              ).map((f) => f.label).join(',')
                            }]
                            : [],
                          [
                            Object.assign(
                              {
                                fieldLabel: who + 'Other requests to allow, from a run\'s error (optional, one per line)',
                                fieldName: 'moreAllow_' + k,
                                fieldType: 'textarea',
                                placeholder: '10 POST portal.example.com/path'
                              },
                              (
                                (lines) => (lines.length ? { defaultValue: lines.join('\n') } : { })
                              )(
                                was
                                  ? was.flatMap(
                                    (x, i) => (
                                      kept(i + 1)
                                        ? [].concat(x.allow ?? []).filter(
                                          (a) => a && !ok.some(
                                            (f) => f.step === i + 1 && a.method === f.method && a.host === f.host && a.path === f.path
                                          )
                                        ).map((a) => (i + 1) + ' ' + a.method + ' ' + a.host + a.path)
                                        : []
                                    )
                                  )
                                  : []
                              )
                            ),
                            Object.assign(
                              {
                                fieldLabel: who + 'Steps that run only when a variable is true (optional, one group per line)',
                                fieldName: 'groups_' + k,
                                fieldType: 'textarea',
                                placeholder: '9-14 exportSales'
                              },
                              (
                                (lines) => (lines.length ? { defaultValue: lines.join('\n') } : { })
                              )(
                                was
                                  ? was.map((x, i) => i).filter(
                                    (i) => was[i] && typeof was[i].runIf === 'string'
                                      && (i === 0 || !was[i - 1] || was[i - 1].runIf !== was[i].runIf)
                                  ).map(
                                    (i) => (
                                      (to) => (
                                        Array.from({ length: to - i }, (x, j) => i + j + 1).every((n) => kept(n))
                                          ? (i + 1) + '-' + to + ' ' + was[i].runIf
                                          : ''
                                      )
                                    )(
                                      was.findIndex((x, j) => j > i && (!x || x.runIf !== was[i].runIf)) === -1
                                        ? was.length
                                        : was.findIndex((x, j) => j > i && (!x || x.runIf !== was[i].runIf))
                                    )
                                  ).filter((x) => x)
                                  : []
                              )
                            )
                          ]
                        )
                      )(
                        found.filter((f) => f.allowable === true),
                        (n) => Boolean(was && was[n - 1] && now[n - 1] && same(was[n - 1], now[n - 1]))
                      )
                    )(
                      Array.isArray(l.requestsFound) ? l.requestsFound : [],
                      approvedOf(l),
                      Array.isArray(l.steps?.steps) ? l.steps.steps : []
                    ),
                  (
                    fit
                      ? [{
                        fieldType: 'html',
                        html: '<p><strong>' + fit + ' The warning at the top says what to do.</strong></p>'
                      }]
                      : []
                  ).concat([
                    // The AI choices signed with the approval, ticked as the node's defaults (AI_REPAIR_OPTION).
                    {
                      fieldLabel: who + 'AI Repair',
                      fieldName: 'aiRepair_' + k,
                      fieldType: 'checkbox',
                      fieldOptions: { values: [{ option: AI_REPAIR_OPTION }] },
                      defaultValue: AI_REPAIR_OPTION
                    },
                    {
                      fieldLabel: who + 'Pictures',
                      fieldName: 'pictures_' + k,
                      fieldType: 'checkbox',
                      fieldOptions: { values: [{ option: PICTURES_OPTION }] }
                    },
                    {
                      fieldLabel: who + 'Decision',
                      fieldName: 'decision_' + k,
                      fieldType: 'radio',
                      fieldOptions: { values: [{ option: 'Approve and sign' }, { option: 'Reject' }].concat(EDITS_ON_PAGE(lists) ? [{ option: EDITED_STEPS_OPTION }] : []) },
                      requiredField: true
                    }
                  ])
                )
              )(
                l.steps?.surface === 'desktop',
                l.steps?.surface === 'desktop' ? l.writeCandidates ?? [] : [],
                lists.length > 1 ? String(l.name ?? '') + ': ' : ''
              )
            )
        )(
          $('Import steps').all(1).map((i) => i.json),
          ESCAPE_HTML,
          (l, e) => (
            (desktop, notRun, steps, flags) => '<p>'
              + [
                desktop
                  ? 'Opens ' + String(l.steps.app?.exe ?? '') + ' on the desktop runner.'
                  : (
                    flags.filter((f) => f.startsWith('host: ')).length
                      ? 'Opens '
                        + flags.filter((f) => f.startsWith('host: ')).map((f) => f.slice(6)).join(', ')
                        + '.'
                      : ''
                  )
              ].concat(
                steps.some((s) => s.signIn) ? ['Signs in with the RPA Site Login.'] : [],
                flags.filter((f) => f.startsWith('form submission: ')).map(
                  (f) => 'Submits a form: ' + f.slice(17) + '.'
                ),
                steps.map((s, i) => (s.expectFile || s.download ? i + 1 : 0)).filter((i) => i).map(
                  (i) => 'Returns a file to n8n: step ' + i + '.'
                ),
                flags.filter(
                  (f) =>
                    !/^(host|form submission|desktop app|file returned to n8n|candidate write|write): /.test(f)
                    && f !== 'download step'
                ).map(
                  (f) => (
                    (f) => ((w) => (w ? f.replace(w[0], w[1]) : f.charAt(0).toUpperCase() + f.slice(1) + '.'))(
                      [
                        [
                          /^count unverified: [\s\S]*$/,
                          'The page states no total, so the number of rows read is not checked against one.'
                        ],
                        [
                          /^extract-fields-dropped$/,
                          'Reads fewer fields than the version before: check that each row still has what you need.'
                        ],
                        [
                          /^interrupt: when ([\s\S]*) shows, click ([\s\S]*)$/,
                          'Closes a pop-up: when $1 shows, it clicks $2.'
                        ],
                        [
                          /^secret fill: a step types the run variable ([\s\S]*)$/,
                          'Types a secret: the run variable $1.'
                        ],
                        [
                          /^password change: a step sets a new password from the run variable ([\s\S]*)$/,
                          'Sets a new password from the run variable $1 when the site asks for one.'
                        ],
                        [
                          /^clipboard read: (step \d+) \(([\s\S]*?)\) returns the clipboard's text to n8n as ([\s\S]*?) \(the desktop runner[\s\S]*$/,
                          'Gives the clipboard\'s text to n8n: $1 ($2), as $3. The desktop runner allows this only when its policy allows clipboard reads.'
                        ]
                      ].find((p) => p[0].test(f))
                    )
                  )(f)
                ),
                [
                  desktop
                    ? 'Not tried by the import: read every step before you approve.'
                    : notRun
                    ? 'Not run by the import: check every step, each form\'s target and each download before you approve.'
                    : String(l.evidenceLine ?? '').split('; ')[0].replace(' (the page states no total)', '')
                      + '.'
                ]
              ).filter((x) => x).map(e).join('<br>')
              + '</p>'
              + (
                String(l.leftOutList ?? '')
                  ? '<p><b>⚠ Left out by the import:</b><br>'
                    + e(l.leftOutList).split('\n').join('<br>')
                    + '</p>'
                  : ''
              )
              + '<p><b>The steps</b></p>'
              + (
                (a) => (
                  a.length
                    ? '<p><em>'
                      + (steps.length - a.length)
                      + (steps.length - a.length === 1 ? ' recorded step' : ' recorded steps')
                      + ', plus '
                      + a.length
                      + ' the import added (waits for each window'
                      + (a.some((r) => r.marks.includes('returns a file')) ? ', the returned file' : '')
                      + ')</em></p>'
                    : ''
                )
              )((l.reviewSteps ?? []).filter((r) => r.added))
              + '<ol>'
              + (l.reviewSteps ?? []).map(
                (r) => '<li>'
                  + ((t) => (r.added ? '<i>' + t + '</i>' : t))(
                    e(r.text)
                      + (
                        typeof r.describedAs === 'string'
                          ? (
                            r.quiet === true
                              ? ' <em>(' + (r.byAi === true ? 'the AI describes it as: ' : 'the author calls it: ') + e(r.describedAs) + ')</em>'
                              : ' <strong>(described differently as: ' + e(r.describedAs) + ')</strong>'
                          )
                          : ''
                      )
                      + (r.marks.length ? ' <em>· ' + e(r.marks.join('; ')) + '</em>' : '')
                  )
                  + (
                    Array.isArray(r.each) && r.each.length
                      ? '<ul>'
                        + r.each.map(
                          (x) => '<li>On each page: '
                            + e(x.text)
                            + (
                              typeof x.describedAs === 'string'
                                ? (
                                  x.quiet === true
                                    ? ' <em>(' + (x.byAi === true ? 'the AI describes it as: ' : 'the author calls it: ') + e(x.describedAs) + ')</em>'
                                    : ' <strong>(described differently as: ' + e(x.describedAs) + ')</strong>'
                                )
                                : ''
                            )
                            + (x.marks.length ? ' <em>· ' + e(x.marks.join('; ')) + '</em>' : '')
                            + '</li>'
                        ).join('')
                        + '</ul>'
                      : ''
                  )
                  + '</li>'
              ).join('')
              + '</ol>'
          )(
            l.steps?.surface === 'desktop',
            String(l.evidenceLine ?? '').startsWith('Not replayed:'),
            Array.isArray(l.steps?.steps) ? l.steps.steps : [],
            (l.safetyFlags ?? []).map(String)
          ),
          (l, n, e) => (
            (desktop, notRun) => (n > 1 ? '<p><b>' + e(l.name) + '</b></p>' : '')
              + '<p><em><b>Safety flags:</b> '
              + e(l.safetyLine)
              + '</em></p>'
              + (
                String(l.leftOutList ?? '')
                  ? '<p><em><b>Left out by the import (the source does these, the steps do not):</b><br>'
                    + e(l.leftOutList).split('\n').join('<br>')
                    + '</em></p>'
                  : ''
              )
              + '<p><em><b>Evidence'
              + (notRun ? '' : ' (as reported by the run)')
              + ':</b> '
              + e(l.evidenceLine)
              + '</em></p>'
              + '<p><em><b>'
              + (
                desktop
                  ? 'The steps'
                  : notRun
                  ? 'What changed (as written; these steps were never run)'
                  : 'What changed (as reported by the run)'
              )
              + ':</b><br>'
              + e(l.changeList).split('\n').join('<br>')
              + '</em></p>'
              + (
                String(l.attachmentNames ?? '')
                  ? '<p><em>Screenshots of the replay are in this execution in n8n, on the Repaired Steps output of Import steps.</em></p>'
                  : ''
              )
          )(
            l.steps?.surface === 'desktop',
            l.steps?.surface === 'desktop' || String(l.evidenceLine ?? '').startsWith('Not replayed:')
          ),
          (c) => 'Step '
            + c.step
            + ': '
            + String(c.intent).split(',').join(';').split('<').join('‹').split('>').join('›'),
          $('Settings').first().json.showDetails === true,
          (l) => (
            (r) => {
              if (!r) return null;
              try {
                const d = JSON.parse(String(r.steps));
                return Array.isArray(d) ? d : d && Array.isArray(d.steps) ? d.steps : null;
              } catch (x) { return null; }
            }
          )(
            (
              (r, k) => r !== null
                && Boolean(k.approvedVersion)
                && k.approvedVersion.signatureFits === true
                && String(k.approvedVersion.version) === String(r.version)
            )((APPROVED_OF_LIST), SIGN_STEPS_JSON)
              ? (APPROVED_OF_LIST)
              : null
          ),
          (l) => (
            (APPROVED_OF_LIST) === null
              ? ''
              : (
                (r, k) => r !== null
                  && Boolean(k.approvedVersion)
                  && k.approvedVersion.signatureFits === true
                  && String(k.approvedVersion.version) === String(r.version)
              )((APPROVED_OF_LIST), SIGN_STEPS_JSON)
              ? 'The ticks start as the approved version had them. '
              : 'The ticks start from the rule: the marks of the stored version are not ticked, because its signature '
                + (
                  (SIGN_STEPS_JSON).approvedVersion?.signatureFits === false
                    ? 'does not fit this form'
                    : 'could not be checked'
                )
                + '. '
          ),
          (a, b) => ((k) => k(a) === k(b))(
            (v) => {
              const c = (x) => (
                Array.isArray(x)
                  ? '[' + x.map(c).join(',') + ']'
                  : x !== null && typeof x === 'object'
                  ? '{'
                    + Object.keys(x).filter((y) => !['write', 'allow', 'runIf'].includes(y)).sort().map(
                      (y) => JSON.stringify(y) + ':' + c(x[y])
                    ).join(',')
                    + '}'
                  : JSON.stringify(x === undefined ? null : x)
              );
              return c(v);
            }
          )
        )
      )
    )(
      (
        (k, e) => (
          k.approvedVersion && k.approvedVersion.signatureFits === false
            ? '⚠ Version '
              + e(k.approvedVersion.version)
              + ' does not fit this form: it was signed '
              + (
                k.approvedVersion.desktop
                  ? ''
                  : (
                    k.siteLogin
                      ? 'for another Site Login than "' + e(k.siteLogin) + '"'
                      : 'for a Site Login, which this form does not have'
                  )
                    + ', or '
              )
              + 'with another signing key, or its row was changed after it was approved.'
            : ''
        )
      )(
        // The first stored row Sign steps' check found not to fit (on an upload of several step lists, any of them),
        // else its check of the version that runs now.
        ($('Sign steps').isExecuted ? $('Sign steps').all().map((i) => i.json) : []).find(
          (j) => j.checkOnly === true && Boolean(j.approvedVersion) && j.approvedVersion.signatureFits === false
        )
          ?? (SIGN_STEPS_JSON),
        ESCAPE_HTML_CH
      ),
      // A comparison line, as the review page shows it, for the step list `which` (the version that runs now when
      // none is named). Each stored row The approved version lists (rows) went through Sign steps' check, in that order
      // (Rows to check). A row whose signature does not fit is called the stored version, never the approved one, and
      // never unchanged; a list whose row the check did not reach says to read every step.
      (
        (rows, checks, first, running) =>
          (line, which) => (
            (name) => (
              (i) => (
                (k, n) => (
                  name === '' || !String(line).startsWith(name + ': ')
                    ? String(line)
                    : k === null
                    ? name + ': could not be compared with the stored version ' + n + ': read every step.'
                    : k.approvedVersion && k.approvedVersion.signatureFits === false
                    ? String(line).split(name + ': unchanged from the approved version ' + n + '.').join(
                      name
                        + ': these are the steps of the stored version '
                        + n
                        + ', whose signature does not fit this form (the warning says what that can mean).'
                    ).split('the approved version ' + n + ':').join(
                      'the stored version ' + n + ', whose signature does not fit this form:'
                    ).split('the approved version').join('the stored version')
                    : String(line)
                )
              )(
                // Before Rows to check (no rows): only the version that runs now was checked, as Sign steps' first item.
                rows.length === 0
                  ? (name === first ? checks[0] ?? { } : { })
                  : i >= 0 && checks[i] && checks[i].checkOnly === true
                  ? checks[i]
                  : null,
                String(
                  (
                    rows.length === 0
                      ? (name === first && checks[0] && checks[0].approvedVersion ? checks[0].approvedVersion : { })
                      : i >= 0 && checks[i] && checks[i].approvedVersion
                      ? checks[i].approvedVersion
                      : i >= 0
                      ? rows[i]
                      : running.find((r) => r.name === name) ?? { }
                  ).version ?? ''
                )
              )
            )(rows.findIndex((r) => r.name === name))
          )(which === undefined ? first : which)
      )(
        $('The approved version').isExecuted && Array.isArray($('The approved version').first().json.rows)
          ? $('The approved version').first().json.rows
          : [],
        $('Sign steps').isExecuted ? $('Sign steps').all().map((i) => i.json) : [],
        $('The approved version').isExecuted ? String($('The approved version').first().json.name ?? '') : '',
        $('What it replaces').isExecuted ? $('What it replaces').first().json.running : []
      )
    )
      // The step editor, last on the page: a link that opens each list's steps in it (EDITOR_LINK), and for a new import
      // of one list (EDITS_ON_PAGE) the box for the edited steps, taken with the decision EDITED_STEPS_OPTION: they go
      // through Import steps again and come back to this page. Otherwise a line says how to bring edited steps back.
      .concat(
        (
          (lists, edits) => [{
            fieldType: 'html',
            html: lists.map(
              (l) => EDITOR_LINK(JSON.stringify(l.steps ?? null), lists.length > 1 ? String(l.name ?? '') : '')
            ).join('')
              + '<p><em>'
              + (
                edits
                  ? 'To use edited steps, paste them in the box below and choose ' + EDITED_STEPS_OPTION + ': the import checks them and tries them again and shows this page again. Nothing is signed until you approve.'
                  : $('The bot to change').isExecuted
                  ? 'To use edited steps, choose Reject, then on the import form leave Bot file empty, type the bot\'s name and choose Change the steps as JSON.'
                  : 'To use edited steps, choose Reject and upload each step list again on the import form.'
              )
              + '</em></p>'
          }].concat(
            edits
              ? [{
                fieldLabel: 'Edited steps (JSON). Only with ' + EDITED_STEPS_OPTION + '.',
                fieldName: 'editedSteps',
                fieldType: 'textarea',
                requiredField: false
              }]
              : []
          )
        )(
          $('Import steps').all(1).map((i) => i.json),
          EDITS_ON_PAGE($('Import steps').all(1))
        )
      )
  // "$" goes out as \u0024: n8n puts this text in with String.replace, where "$&" or "$$" would change it.
  ).split('$').join('\\u0024')
}}
