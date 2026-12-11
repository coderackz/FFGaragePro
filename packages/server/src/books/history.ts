/**
 * Edit history: an edit's or delete's reversal and the entry it reverses, when both sit on the same date. They cancel
 * out, so hiding them changes no total. A pair split by a lock (the reversal on the first open day) stays visible.
 * Returns an SQL condition, true for entries to show, for the journal_entries alias given.
 */
export function hideEditHistory(alias = "e"): string {
  return `NOT (${alias}.edit_reversal = 1 AND ${alias}.date = (SELECT o.date FROM journal_entries o WHERE o.id = ${alias}.reverses_id))
    AND NOT EXISTS (SELECT 1 FROM journal_entries h WHERE h.reverses_id = ${alias}.id AND h.edit_reversal = 1 AND h.date = ${alias}.date)`;
}

/**
 * Not part of an edit's history at all, whatever the dates: neither an edit's or delete's reversal nor an entry one
 * reverses. What's left is what actually moved money (bank reconciliation matches only these).
 */
export function notEditHistory(alias = "e"): string {
  return `${alias}.edit_reversal = 0 AND NOT EXISTS (SELECT 1 FROM journal_entries h WHERE h.reverses_id = ${alias}.id AND h.edit_reversal = 1)`;
}
