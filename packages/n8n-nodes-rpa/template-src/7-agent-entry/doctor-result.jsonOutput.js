// Template: 7-agent-entry.json
// Node: Doctor result
// Parameter: jsonOutput
//
// What is set up and what is missing, each with the fix and who makes it. The browser, the Site Login and the One-Time
// Code Workflow are what Try steps has (by name, never their values); approval by email, its approver and the mail to
// the approvers for every signed version are what the setup command found when it last ran (Set by setup).

={{
  (
    (s, f, wf) => ({
      envelope: {
        ok: true,
        command: 'doctor',
        data: [
          { item: 'n8n MCP connection', ok: true, fix: '', decidedBy: 'person' },
          {
            item: 'browser service',
            ok: Boolean(s.browser),
            fix: s.browser ? '' : 'Ask the person to connect a browser service: npx n8n-nodes-rpa setup --browser-url <ws-url> with the token in RPA_BROWSER_TOKEN makes the RPA Browser credential and picks it here.',
            decidedBy: 'person'
          },
          {
            item: 'Site Login',
            ok: Boolean(s.siteLogin),
            fix: s.siteLogin ? '' : 'Ask the person to make an RPA Site Login for the site in n8n (they type the password), then run npx n8n-nodes-rpa setup --site-login "<its name>" to pick it here.',
            decidedBy: 'person'
          },
          {
            item: 'One-Time Code Workflow',
            ok: s.codeWorkflow === true,
            fix: s.codeWorkflow === true ? '' : 'Only for a site that sends a one-time code at sign-in. First choice: the account\'s authenticator key in the Site Login\'s TOTP Secret, which needs no workflow. Otherwise the person imports RPA: 6 One-time code, sets up its mailbox, publishes it and runs npx n8n-nodes-rpa setup --code-workflow "RPA: 6 One-time code".',
            decidedBy: 'person'
          },
          {
            item: 'approval by email',
            ok: f.emailApproval === true && wf !== '',
            fix: f.emailApproval === true && wf !== '' ? '' : 'Ask the person to set up approval by email: import RPA: 3 Approve steps, follow its Set once note (a mail account on its email nodes), publish it, then run npx n8n-nodes-rpa setup again. Until then approve answers needsForm, and the person approves on the import form.',
            decidedBy: 'person'
          },
          {
            item: 'approver',
            ok: String(f.approver ?? '') !== '',
            fix: String(f.approver ?? '') !== '' ? '' : 'Ask the person to put the approver\'s address in the Settings node of RPA: 3 Approve steps, publish it, then run npx n8n-nodes-rpa setup again.',
            decidedBy: 'person'
          },
          {
            item: 'mail to the approvers for every signed version',
            ok: f.notifyApprovers === true,
            fix: f.notifyApprovers === true ? '' : 'Ask the person to pick a mail account on Notify approvers in RPA: 5 Import a bot, turn that node on, publish it, then run npx n8n-nodes-rpa setup again.',
            decidedBy: 'person'
          }
        ]
      }
    })
  )($json.setup ?? { }, $('Set by setup').first().json, String($('Send for approval').params.workflowId?.value ?? ''))
}}
