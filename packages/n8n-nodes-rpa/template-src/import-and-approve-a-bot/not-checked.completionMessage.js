// Template: import-and-approve-a-bot.json
// Node: Not checked
// Parameter: completionMessage
//
// Sign steps refused its check (Check refused?): why, that nothing was signed, and on a change that the running
// version keeps running.

={{ (ESCAPE_HTML)($json.error) }}{{
  $('The bot to change').isExecuted
    ? ((e, b) => '\nNothing was signed or changed: ' + e(b.name) + ' version ' + e(b.version) + ' keeps running.')(
      ESCAPE_HTML, $('The bot to change').first().json
    )
    : '\nNothing was signed.'
}}
Details are in the error output of Sign steps in this execution.
