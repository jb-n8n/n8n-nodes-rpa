// Template: import-and-approve-a-bot.json
// Node: Approval by email?
// Parameter: conditions.conditions[0].leftValue
//
// Only with approval "by email", and only a step list that needs no request allowed: one the import's test run
// stopped in at a request it sends (partly replayed), or whose test run blocked a request it sends, can be approved only
// on this form, where the requests can be ticked. RPA: Approve by email would refuse it; the last page says so instead.

={{
  $('Settings').first().json.approval === 'by email'
    && $json.evidence?.stoppedAt === undefined
    && [].concat($json.evidence?.blocked ?? []).length === 0
    && !(Number($json.evidence?.blockedMore ?? 0) > 0)
}}
