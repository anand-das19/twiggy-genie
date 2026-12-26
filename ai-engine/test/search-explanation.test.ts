import { expect, it } from 'vitest'
import { explainEmptySearch, neutralEmptySearch } from '../src/search-explanation.js'

const empty = {
  candidate_count: 0, eligible_count: 0, rejected_count: 0, multiple_restriction_count: 0, rejected_counts: {},
}
const rejected = { ...empty, candidate_count: 1, rejected_count: 1 }

it('scopes no-candidate wording to this search and city', () => {
  expect(explainEmptySearch(empty)).toMatch(/no catalogue dish matched this search in your city/i)
})

it.each([
  ['RESTAURANT_CLOSED', /restaurants are closed/i],
  ['BUDGET_EXCEEDED', /exceed the budget/i],
  ['ETA_EXCEEDED', /exceed the delivery time/i],
  ['DIET_BLOCKED', /dietary restrictions/i],
  ['ALLERGEN_BLOCKED', /allergen you exclude/i],
  ['UNKNOWN_FOOD_DATA', /lacks reliable food safety data/i],
] as const)('explains one authoritative reason for %s', (reason, words) => {
  expect(explainEmptySearch({ ...rejected, rejected_counts: { [reason]: 1 } })).toMatch(words)
})

it('distinguishes overlapping reasons from separate reasons across dishes', () => {
  const counts = { RESTAURANT_CLOSED: 1, BUDGET_EXCEEDED: 1 }
  expect(explainEmptySearch({ ...rejected, multiple_restriction_count: 1, rejected_counts: counts }))
    .toMatch(/restaurant closures and budget limits.*more than one reason/i)
  expect(explainEmptySearch({ ...rejected, candidate_count: 2, rejected_count: 2, rejected_counts: counts }))
    .toMatch(/different matching dishes.*restaurant closures and budget limits/i)
})

it.each([
  ['absent', undefined],
  ['unrecognized code', { ...rejected, rejected_counts: { INVALID: 1 } }],
  ['extra field', { ...empty, dish_id: 'D0001' }],
  ['missing reason counts', rejected],
  ['unexplained candidates', { ...rejected, candidate_count: 2, rejected_count: 2, rejected_counts: { DIET_BLOCKED: 1 } }],
  ['eligible candidates', { ...empty, candidate_count: 1, eligible_count: 1 }],
  ['invalid total', { ...empty, candidate_count: 1 }],
  ['invalid count', { ...rejected, rejected_counts: { DIET_BLOCKED: 1.5 } }],
  ['overlap without extra hits', { ...rejected, multiple_restriction_count: 1, rejected_counts: { DIET_BLOCKED: 1 } }],
  ['extra hits without overlap', { ...rejected, rejected_counts: { DIET_BLOCKED: 1, ALLERGEN_BLOCKED: 1 } }],
  ['impossible overlap', { ...rejected, candidate_count: 3, rejected_count: 3, multiple_restriction_count: 1,
    rejected_counts: { DIET_BLOCKED: 3, ALLERGEN_BLOCKED: 3 } }],
])('keeps neutral wording for %s', (_label, value) => {
  expect(explainEmptySearch(value)).toBe(neutralEmptySearch)
})
