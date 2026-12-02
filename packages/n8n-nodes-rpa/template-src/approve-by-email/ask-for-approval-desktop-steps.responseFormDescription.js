// Template: approve-by-email.json
// Node: Ask for approval (desktop steps)
// Parameter: options.responseFormDescription
//
// The text above the desktop approval form: the version and name (HTML-escaped), and what a tick allows. For a desktop
// AI repair with a verified approved version, that its marks start ticked on the steps it did not change; and which
// steps the steps given marked as writes that the rule does not flag, to tick again.

=Steps version {{
  String($('Repaired steps received').item.json.version ?? '').replace(
    /[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )
}} for {{
  String($('Repaired steps received').item.json.name ?? '').replace(
    /[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )
}}. Tick the steps that save, send or submit, from the numbered list in the email; {{
  (DESKTOP_PROOF)($('Repaired steps received').item.json)
    && (DESKTOP_REPAIR_BASE)($('Repaired steps received').item.json)
    ? 'the ones your approved version marked start ticked on the steps the repair did not change: check them.'
    : 'none is ticked for you.'
}}{{
  (
    // The steps the steps given marked as writes that the rule does not flag: listed unticked, as this form cannot check
    // such a mark.
    (m) => (
      m.length === 0
        ? ''
        : ' '
          + (m.length === 1 ? 'Step ' + m[0] + ' is' : 'Steps ' + m.slice(0, -1).join(', ') + ' and ' + m[m.length - 1] + ' are')
          + ' marked as a write in the steps given, which this form cannot check: tick '
          + (m.length === 1 ? 'it' : 'them')
          + ' again if '
          + (m.length === 1 ? 'it saves, sends or submits.' : 'they save, send or submit.')
    )
  )(
    [].concat($('Repaired steps received').item.json.writeCandidates ?? []).filter(
      (w) => w && w.marked === true && Number.isInteger(w.step)
        && !($('Repaired steps received').item.json.safetyFlags ?? []).some(
          (f) => String(f).startsWith('candidate write: step ' + w.step + ' (')
        )
    ).map((w) => w.step)
  )
}} Ticked steps are allowed to save or send. Allow this app… in the recorder protects the ticked buttons it recorded that have an id of their own, not the standard buttons of Windows dialogs (such as Save in a Save As dialog, OK or Yes), so leave such a step ticked: an unticked step is stopped when it presses a protected button, or a key other than Tab, arrows, Home, End, PageUp, PageDown or Escape in a window that holds one. While the policy of the app protects no button, nothing is stopped.
