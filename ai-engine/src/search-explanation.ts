import { readSearchDiagnostics } from '../../mcp-agents/src/search-diagnostics.js'
import type { SearchDiagnostics } from '../../mcp-agents/src/search-diagnostics.js'

export const neutralEmptySearch = 'No eligible dish matched this request. Try another dish.'

type Reason = keyof SearchDiagnostics['rejected_counts']

const reasons = {
  RESTAURANT_CLOSED: ['Matching restaurants are closed now.', 'restaurant closures'],
  BUDGET_EXCEEDED: ['Matching dishes exceed the budget for this search.', 'budget limits'],
  ETA_EXCEEDED: ['Matching dishes exceed the delivery time limit for this search.', 'delivery time limits'],
  DIET_BLOCKED: ['Matching dishes do not meet your dietary restrictions.', 'dietary restrictions'],
  ALLERGEN_BLOCKED: ['Matching dishes contain an allergen you exclude.', 'excluded allergens'],
  UNKNOWN_FOOD_DATA: ['The catalogue lacks reliable food safety data for the matching dishes.', 'incomplete food safety data'],
} satisfies Record<Reason, [string, string]>

const listReasons = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })

export function explainEmptySearch(value: unknown): string {
  const diagnostics = readSearchDiagnostics(value)
  if (!diagnostics || diagnostics.eligible_count !== 0) return neutralEmptySearch
  const { candidate_count, rejected_count, multiple_restriction_count, rejected_counts } = diagnostics
  if (candidate_count === 0) return 'No catalogue dish matched this search in your city. Try a different dish or search.'

  const blockers = (Object.keys(reasons) as Reason[]).filter(reason => (rejected_counts[reason] ?? 0) > 0)
  const counts = blockers.map(reason => rejected_counts[reason]!)
  const hits = counts.reduce((total, count) => total + count, 0)
  // Each rejected dish contributes one hit. Each dish with overlapping reasons contributes at least one extra.
  const extraHits = hits - rejected_count
  const overlapCapacity = counts.reduce((total, count) => total + Math.min(count, multiple_restriction_count), 0)
  if (!Number.isSafeInteger(hits) || extraHits < multiple_restriction_count
    || extraHits > overlapCapacity - multiple_restriction_count) return neutralEmptySearch

  if (blockers.length === 1) return reasons[blockers[0]][0]
  const labels = listReasons.format(blockers.map(reason => reasons[reason][1]))
  return multiple_restriction_count > 0
    ? `No matching dish meets all the requirements. The catalogue reports ${labels}. Some dishes are blocked for more than one reason.`
    : `Different matching dishes are blocked by different reasons: ${labels}.`
}
