// Template: coding-agent-access.json
// Node: Approval facts
// Parameter: jsonOutput
//
// From n8n's own rows, never the agent's words: the next version (one more than the highest version any row of the name
// has, whatever its status, as the import form gives it: the approval-by-email workflow refuses a version another row
// holds), the versions that wait for the approver, the approver, and why the steps are not sent ('' when they are): no
// name, no step document, a desktop step document (surface "desktop", an object or its JSON text: desktop steps are
// approved on the import form, where the approver ticks the steps that save, send or submit; nothing is imported), an
// approval of this bot still waits, or approval by email is not set up (Send for approval has no workflow; one turned
// off by hand is caught in Approval sent). With the RPA Site Login this workflow imports
// with, when Set by setup names it (the setup command writes the entry's, workflow copy-entry a copy's): Same Site
// Login as approval? compares it with the one RPA: Approve by email signs for before Import for approval signs in.

={{
  (
    (r, rows, f, wf) => (
      (waiting) => ({
        name: r.name,
        version: HIGHEST_VERSION(rows) + 1,
        waiting,
        approver: String(f.approver ?? ''),
        reason: r.name === ''
          ? 'NO_NAME'
          : r.document === undefined || r.document === null
          ? 'NO_DOCUMENT'
          : (
            (d) => d !== null && typeof d === 'object' && !Array.isArray(d) && d.surface === 'desktop'
          )(
            typeof r.document === 'string'
              ? ((t) => { try { return JSON.parse(t); } catch (e) { return null; } })(r.document)
              : r.document
          )
          ? 'DESKTOP_STEPS'
          : waiting.length
          ? 'APPROVAL_OPEN'
          : f.emailApproval !== true || wf === ''
          ? 'NEEDS_FORM'
          : '',
        ...(String(f.importSiteLoginId ?? '') !== ''
          ? { siteLogin: { id: String(f.importSiteLoginId), name: String(f.importSiteLogin ?? '') } }
          : {})
      })
    )(WAITING_VERSIONS(rows))
  )(
    $('Request').first().json,
    $('Rows of the bot').all().map((i) => i.json).filter((x) => x.name === $('Request').first().json.name),
    $('Set by setup').first().json,
    String($('Send for approval').params.workflowId?.value ?? '')
  )
}}
