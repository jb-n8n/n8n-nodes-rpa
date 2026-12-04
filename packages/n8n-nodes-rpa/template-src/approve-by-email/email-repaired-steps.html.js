// Template: approve-by-email.json
// Node: Email repaired steps
// Parameter: html
//
// The HTML email that says a step list is ready for review: the Site Login Sign steps signs for (as Check the approved
// version, which has the same one, names it), its safety flags, what the import left out, the numbered
// steps (the whole bot), what changed (for a repair, compared with the approved version it repairs when its signature
// fits: COMPARED_WITH_BASE, each changed, added or removed step as it was there and as it is now; otherwise a sentence
// that it could not be compared, then what the repair reports), the
// evidence, the hash and which screenshots are attached. A description the chat model wrote reads "the AI describes it
// as" (byAi); in a repair, one it kept reads "as approved in version N" (DESCRIBED_BY). Every value from the run is shown
// as text (LOOKALIKE in snippets.js).

=<!-- Every value below comes from the run (page text, model output): each is shown as text, with look-alikes for <, > and & and a zero-width space in each address, so it cannot restyle or hide parts of this email and mail programs do not make a link of it. -->
<h2>Steps version {{ (LOOKALIKE)($json.version) }} for {{ (LOOKALIKE)($json.name) }} are ready for review</h2>
{{
  (
    (checked, e) => (
      checked
        ? '<p>'
          + (
            checked.siteLogin
              ? 'Signs for the Site Login named "<b>' + e(checked.siteLogin) + '</b>". The workflow that runs the bot must use this Site Login.'
              : 'Signs for no RPA Site Login. The workflow that runs the bot must have none.'
          )
          + '</p>'
        : ''
    )
  )(
    $('Check the approved version').isExecuted
      ? ((list) => (list.length ? list[0].json : null))($('Check the approved version').all())
      : null,
    (LOOKALIKE)
  )
}}
<p style="color:#b00020"><b>Safety flags (what these steps do besides reading pages):</b> {{ (LOOKALIKE)($json.safetyLine) }}</p>
{{
  String($json.leftOutList ?? '')
    ? '<p style="color:#b00020"><b>Left out by the import (the source does these, the steps do not):</b><br>'
      + (LOOKALIKE)($json.leftOutList, true).split('\n').join('<br>')
      + '</p>'
    : ''
}}
{{
  (
    (r, n, e) => (
      Array.isArray(r) && r.length > 0 && r.length === n
        ? '<p><b>The steps</b> (what each one does, built from the step; a description that names another action or site is in red):</p><ol>'
          + r.map(
            (x) => '<li>'
              + e(x.text)
              + (
                typeof x.describedAs === 'string'
                  ? (
                    x.quiet === true
                      ? ' <i style="color:#7e8186">('
                        + DESCRIBED_BY(x.byAi === true, $json.baseVersion)
                        + e(x.describedAs)
                        + ')</i>'
                      : ' <b style="color:#b00020">(described differently as: ' + e(x.describedAs) + ')</b>'
                  )
                  : ''
              )
              + (
                Array.isArray(x.marks) && x.marks.length
                  ? ' <i>· '
                    + e(x.marks.map((m) => String(m).replace(/, starts as [\s\S]*$/, '')).join('; '))
                    + '</i>'
                  : ''
              )
              + (
                Array.isArray(x.each) && x.each.length
                  ? '<ul>'
                    + x.each.map(
                      (y) => '<li>On each page: '
                        + e(y.text)
                        + (
                          typeof y.describedAs === 'string'
                            ? (
                              y.quiet === true
                                ? ' <i style="color:#7e8186">('
                                  + DESCRIBED_BY(y.byAi === true, $json.baseVersion)
                                  + e(y.describedAs)
                                  + ')</i>'
                                : ' <b style="color:#b00020">(described differently as: '
                                  + e(y.describedAs)
                                  + ')</b>'
                            )
                            : ''
                        )
                        + (
                          Array.isArray(y.marks) && y.marks.length
                            ? ' <i>· ' + e(y.marks.join('; ')) + '</i>'
                            : ''
                        )
                        + '</li>'
                    ).join('')
                    + '</ul>'
                  : ''
              )
              + '</li>'
          ).join('')
          + '</ol>'
        : ''
    )
  )($json.reviewSteps, Array.isArray($json.steps?.steps) ? $json.steps.steps.length : -1, (LOOKALIKE))
}}
<p><b>Evidence{{
  String($json.evidenceLine ?? '').startsWith('Not replayed:') ? '' : ' (as reported by the run)'
}}:</b> {{ (LOOKALIKE)($json.evidenceLine) }}</p>
{{
  (
    (j, e, fits, c) => (
      fits
        && Array.isArray(j.changes)
        && j.changes.length > 0
        && j.changes.every((c) => c && c.was === null)
        ? ''
        : fits && c !== ''
        ? '<p><b>What changed:</b> ' + c.map((l) => e(l)).join('<br>') + '</p>'
        : (
          fits && typeof j.baseVersion === 'number'
            ? '<p><b>Not compared:</b> no approved version '
              + e(j.baseVersion)
              + ' of '
              + e(j.name)
              + ' was found whose signature fits, so these steps could not be compared with an approved version. Read every step.</p>'
              + '<p><b>What the repair reports it changed:</b><br>'
            : '<p><b>What changed'
              + (
                String(j.evidenceLine ?? '').startsWith('Not replayed:')
                  ? ' (as written; these steps were never run)'
                  : ' (as reported by the run)'
              )
              + ':</b><br>'
        )
          + (
            Array.isArray(j.reviewChanges)
              && Array.isArray(j.changes)
              && j.reviewChanges.length === j.changes.length
              ? j.reviewChanges.map(
                (x) => e(x.change)
                  + ': '
                  + (
                    x.change === 'Removed'
                      ? e(x.was)
                      : (x.step ? 'step ' + e(x.step) + (x.onEachPage ? ', on each page' : '') + ', ' : '')
                        + e(x.text)
                        + (
                          typeof x.describedAs === 'string'
                            ? (
                              x.quiet === true
                                ? ' <i style="color:#7e8186">('
                                  + ((CHANGE_BY_AI)(j, x) ? 'the AI describes it as: ' : 'the author calls it: ')
                                  + e(x.describedAs)
                                  + ')</i>'
                                : ' <b style="color:#b00020">(described differently as: '
                                  + e(x.describedAs)
                                  + ')</b>'
                            )
                            : ''
                        )
                        + (
                          typeof x.was === 'string'
                            ? ' <i style="color:#7e8186">(was: ' + e(x.was) + ')</i>'
                            : ''
                        )
                  )
              ).join('<br>')
              : e(j.changeList, true).split('\n').join('<br>')
          )
          + '</p>'
    )
  )(
    $json,
    (LOOKALIKE),
    Array.isArray($json.reviewSteps)
      && $json.reviewSteps.length > 0
      && Array.isArray($json.steps?.steps)
      && $json.reviewSteps.length === $json.steps.steps.length,
    (COMPARED_WITH_BASE)($json)
  )
}}
<p>Steps hash: <code>{{ (LOOKALIKE)($json.hash) }}</code>. {{
  ({
    'before,after': 'Screenshots before and after the change are attached.',
    'after': 'A screenshot after the change is attached (a first run has no before).',
    'before': 'A screenshot before the change is attached.'
  })[String($json.attachmentNames ?? '')]
    ?? 'No screenshots are attached.'
}} The next email has the Approve and Reject buttons.</p>
