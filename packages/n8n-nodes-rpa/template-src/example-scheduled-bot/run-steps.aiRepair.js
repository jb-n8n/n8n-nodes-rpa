// Template: example-scheduled-bot.json
// Node: Run steps
// Parameter: aiRepair
//
// AI Repair is on only while no version of this feed holds it, the two cases REPAIR_WAITING words: an unexpired pending
// row (a repair waiting for a person's decision, which a new repair would only propose again), and a failed row
// (approved, but RPA: Approve by email could not sign it) newer than the version in use, which a new repair would meet
// again. Both come from Get pending (FEED_VERSIONS, VERSION_IN_USE), which runs before Run steps.

={{
  ((rows, inUse) => rows.filter(
    (r) => (r.status === 'failed' ? !(Number(r.version) <= inUse) : r.status === 'pending' && DateTime.fromISO(r.expiresAt) > $now)
  ).length === 0)(FEED_VERSIONS, VERSION_IN_USE)
}}
