// Template: coding-agent-access.json
// Node: Doctor result
// Parameter: jsonOutput
//
// What is set up and what is missing, each with the fix and who makes it. The browser, the Site Login and the One-Time
// Code Workflow are what Try steps has (by name, never their values), and so is the package version of the RPA node; approval by email, its approver and the mail to
// the approvers for every signed version are what the setup command found when it last ran (Set by setup).

={{
  (
    (s, f, wf) => ({
      envelope: ENVELOPE_OK('doctor', [
        { item: 'n8n MCP connection', ok: true, fix: '', decidedBy: 'person' },
        {
          item: 'RPA node version',
          ok: typeof s.version === 'string' && s.version !== '',
          fix: typeof s.version === 'string' && s.version !== '' ? '' : 'This RPA node is older than 0.3 and does not say its version. Ask the person for it (n8n: Settings → Community nodes), or to upgrade the node: the n8n-nodes-rpa command needs the version of the node that runs the steps.',
          decidedBy: 'person',
          version: typeof s.version === 'string' ? s.version : ''
        },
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
          fix: s.codeWorkflow === true ? '' : 'Only for a site that sends a one-time code at sign-in. First choice: the account\'s authenticator key in the Site Login\'s TOTP Secret, which needs no workflow. Otherwise the person imports RPA: One-time sign-in code, sets up its mailbox, publishes it and runs npx n8n-nodes-rpa setup --code-workflow "RPA: One-time sign-in code".',
          decidedBy: 'person'
        },
        {
          item: 'approval by email',
          ok: f.emailApproval === true && wf !== '',
          fix: f.emailApproval === true && wf !== '' ? '' : 'Ask the person to set up approval by email: import RPA: Approve by email, follow its Set once note (a mail account on its email nodes), publish it, then run npx n8n-nodes-rpa setup again. Until then approve answers needsForm, and the person approves on the import form.',
          decidedBy: 'person'
        },
        {
          item: 'approver',
          ok: String(f.approver ?? '') !== '',
          fix: String(f.approver ?? '') !== '' ? '' : 'Ask the person to put the approver\'s address in the Settings node of RPA: Approve by email, publish it, then run npx n8n-nodes-rpa setup again.',
          decidedBy: 'person'
        },
        {
          item: 'mail to the approvers for every signed version',
          ok: f.notifyApprovers === true,
          fix: f.notifyApprovers === true ? '' : 'Ask the person to pick a mail account on Notify approvers in RPA: Import and approve a bot, turn that node on, publish it, then run npx n8n-nodes-rpa setup again.',
          decidedBy: 'person'
        }
      ])
    })
  )($json.setup ?? { }, $('Set by setup').first().json, String($('Send for approval').params.workflowId?.value ?? ''))
}}
