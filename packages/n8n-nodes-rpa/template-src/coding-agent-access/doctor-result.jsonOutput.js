// Template: coding-agent-access.json
// Node: Doctor result
// Parameter: jsonOutput
//
// What is set up and what is missing, each with the fix, who makes it and which bots need it (neededFor: 'browser bots'
// for the browser, the Site Login and the One-Time Code Workflow, which a desktop bot does not use, and their fix says
// so; 'browser and desktop bots' for the rest). An agent that builds a desktop bot leaves the browser items as they
// are; one that builds a browser bot fixes them. Nothing here guesses which bots the person wants. The browser, the Site Login and the One-Time
// Code Workflow are what Try steps has (by name, never their values), and so is the package version of the RPA node; approval by email, its approver and the mail to
// the approvers for every signed version are what the setup command found when it last ran (Set by setup), so approve
// acts on them too: one the person set up after that stays not ok until the setup command runs again, and its fix says
// first that running it again is then all it takes, with the command. The id of
// RPA: Approved steps is the one the setup command picked on Rows of the bot: an agent's bot calls it by that id, and
// the n8n MCP may not list it (it is not available in MCP, and may be in a project the agent's user is not in).

={{
  (
    (s, f, wf, v, r) => ({
      envelope: ENVELOPE_OK('doctor', [
        { item: 'n8n MCP connection', ok: true, fix: '', decidedBy: 'person', neededFor: 'browser and desktop bots' },
        {
          item: 'RPA node version',
          ok: v !== '',
          fix: v !== '' ? '' : 'This RPA node is older than 0.3, or its version is not a plain version such as 0.3.0. Ask the person for the version (n8n: Settings → Community nodes), or to upgrade the node and run npx n8n-nodes-rpa setup again: the n8n-nodes-rpa command needs the version of the node that runs the steps.',
          decidedBy: 'person',
          neededFor: 'browser and desktop bots',
          version: v
        },
        {
          item: 'RPA: Approved steps',
          ok: r !== '',
          fix: r !== '' ? '' : 'Ask the person to run npx n8n-nodes-rpa setup again: it makes RPA: Approved steps, publishes it and picks it on this workflow. A bot you build calls it by this id.',
          decidedBy: 'person',
          neededFor: 'browser and desktop bots',
          id: r
        },
        {
          item: 'browser service',
          ok: Boolean(s.browser),
          fix: s.browser ? '' : 'Only for browser bots: ask the person to connect a browser service. npx n8n-nodes-rpa setup --browser-url <ws-url> with the token in RPA_BROWSER_TOKEN makes the RPA Browser credential and picks it here.',
          decidedBy: 'person',
          neededFor: 'browser bots'
        },
        {
          item: 'Site Login',
          ok: Boolean(s.siteLogin),
          fix: s.siteLogin ? '' : 'Only for browser bots: ask the person to make an RPA Site Login for the site in n8n (they type the password), then run npx n8n-nodes-rpa setup --site-login "<its name>" to pick it here.',
          decidedBy: 'person',
          neededFor: 'browser bots'
        },
        {
          item: 'One-Time Code Workflow',
          ok: s.codeWorkflow === true,
          fix: s.codeWorkflow === true ? '' : 'Only for browser bots, on a site that sends a one-time code at sign-in. First choice: the account\'s authenticator key in the Site Login\'s TOTP Secret, which needs no workflow. Otherwise the person imports RPA: One-time sign-in code, sets up its mailbox, publishes it and runs npx n8n-nodes-rpa setup --code-workflow "RPA: One-time sign-in code". With the approvals in a project of their own (setup --profile enterprise), you do not see that workflow and your workflows may not call it: the person wires the one-time code into each bot.',
          decidedBy: 'person',
          neededFor: 'browser bots'
        },
        {
          item: 'approval by email',
          ok: f.emailApproval === true && wf !== '',
          fix: f.emailApproval === true && wf !== '' ? '' : 'When npx n8n-nodes-rpa setup last ran, it found no RPA: Approve by email that was published with a mail account on its email nodes and an approver, and approve answers needsForm until it finds one. If the person set it up after that, ask them to run npx n8n-nodes-rpa setup again: nothing else. Otherwise ask them to import RPA: Approve by email, follow its Set once note (a mail account on its email nodes, the approver), publish it, then run npx n8n-nodes-rpa setup again; until then the person approves on the import form. With the approvals in a project of their own (setup --profile enterprise), you do not see that workflow: the person imports it there, does what the setup command lists for it under Left for you, and wires approval by email into each bot.',
          decidedBy: 'person',
          neededFor: 'browser and desktop bots'
        },
        {
          item: 'approver',
          ok: String(f.approver ?? '') !== '',
          fix: String(f.approver ?? '') !== '' ? '' : 'When npx n8n-nodes-rpa setup last ran, it found no approver\'s address in the Settings node of RPA: Approve by email. If the person put one there after that, ask them to run npx n8n-nodes-rpa setup again: nothing else. Otherwise ask them to put the approver\'s address there, publish the workflow, then run npx n8n-nodes-rpa setup again.',
          decidedBy: 'person',
          neededFor: 'browser and desktop bots'
        },
        {
          item: 'mail to the approvers for every signed version',
          ok: f.notifyApprovers === true,
          fix: f.notifyApprovers === true ? '' : 'When npx n8n-nodes-rpa setup last ran, Notify approvers in RPA: Import and approve a bot was off or had no mail account. If the person set it up after that, ask them to run npx n8n-nodes-rpa setup again: nothing else. Otherwise ask them to pick a mail account on Notify approvers, turn that node on, publish the workflow, then run npx n8n-nodes-rpa setup again.',
          decidedBy: 'person',
          neededFor: 'browser and desktop bots'
        }
      ])
    })
  )(
    $json.setup ?? { },
    $('Set by setup').first().json,
    String($('Send for approval').params.workflowId?.value ?? ''),
    // The version goes into a command the agent runs (npx n8n-nodes-rpa@<version>): only a plain version passes, never another package spec.
    ((x) => (typeof x === 'string' && x.length <= 40 && /^\d+\.\d+\.\d+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/.test(x) ? x : ''))(($json.setup ?? { }).version),
    // A workflow id as n8n makes them, never an expression: else empty.
    ((x) => (typeof x === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(x) ? x : ''))($('Rows of the bot').params.workflowId?.value)
  )
}}
