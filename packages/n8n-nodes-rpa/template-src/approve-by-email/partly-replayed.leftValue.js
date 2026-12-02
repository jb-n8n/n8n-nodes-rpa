// Template: approve-by-email.json
// Node: Partly replayed?
// Parameter: conditions.conditions[0].leftValue
//
// Browser steps that need a request allowed: the import's test run stopped in them at a request they send (partly
// replayed), or blocked one or more requests they send. By email no request can be allowed, so they are approved on
// the import form only.

={{
  $('Repaired steps received').item.json.evidence?.stoppedAt !== undefined
    || [].concat($('Repaired steps received').item.json.evidence?.blocked ?? []).length > 0
    || Number($('Repaired steps received').item.json.evidence?.blockedMore ?? 0) > 0
}}
