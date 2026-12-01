// Template: 7-agent-entry.json
// Node: Other Site Login
// Parameter: jsonOutput
//
// The steps were imported with another RPA Site Login than the one RPA: 3 Approve steps signs for (Set by setup, from
// its Sign steps): approved there, a bot that runs them would fail script_untrusted, so they are not sent. The person
// approves them on an import form with the Site Login the bot runs with.

={{
  (
    (x, f, name, e) => (
      (signsFor, importedWith) => ({
        envelope: {
          ok: true,
          command: 'approve',
          data: {
            sent: false,
            version: x.version,
            approver: $('Approval facts').first().json.approver,
            needsForm: true,
            reason: 'RPA: 3 Approve steps signs for ' + signsFor + ', and these steps were imported with ' + importedWith + ': a bot it approved would fail script_untrusted.',
            fix: x.siteLogin?.id
              ? 'Ask the person to approve the bots of ' + importedWith + ' on that Site Login\'s own import form: they run npx n8n-nodes-rpa setup --new-workflow --site-login "<its name>" once, then upload the step document there.'
              : 'Ask the person to approve these steps on an import form whose RPA Site Login is the one the bot runs with (RPA: 5 Import a bot).',
            decidedBy: 'person',
            message: 'Version ' + x.version + ' of "' + name + '" was not sent: RPA: 3 Approve steps signs for ' + signsFor + ', and these steps were imported with ' + importedWith + '. The person approves them on an import form with the Site Login the bot runs with.'
          }
        }
      })
    )(
      String(f.approvalSiteLoginId ?? '') !== '' ? 'the Site Login "' + e(f.approvalSiteLogin) + '"' : 'no RPA Site Login',
      x.siteLogin?.id ? '"' + e(x.siteLogin.name) + '"' : 'no RPA Site Login'
    )
  )($json, $('Set by setup').first().json, (BOT_NAME)($json.name), (BOT_NAME))
}}
