import { describe, expect, it } from 'vitest'
import { mergeRequest } from '../src/active-request.js'
import type { Intent } from '../src/intent.js'

const base: Intent = {
  action: 'search', query: null, quantity: null, selected_item: null, diet: null, allergens: null,
  budget_inr: null, min_rating: null, spice: null, max_eta: null,
}

describe('active request replacement and refinement', () => {
  it('replaces old dish preferences and limits on a new search but retains dietary safety context', () => {
    const first = mergeRequest({ ...base, query: 'fried rice', restaurant: 'Old Kitchen', quoted_price_inr: 250,
      quantity: 2, diet: 'jain', allergens: ['peanut'], budget_inr: 300, max_eta: 30, spice: 4, min_rating: 4 }, null, 'Find Jain fried rice.')
    first.options = [{ restaurant_id: 'R003', dish_id: 'D0001', unit_price_inr: 250, eta_minutes: 25 }]
    const next = mergeRequest({ ...base, query: 'noodles', diet: 'veg' }, first, 'Find vegetarian noodles.')
    expect(next.intent).toMatchObject({ query: 'noodles', restaurant: null, quoted_price_inr: null, quantity: null,
      diet: 'veg', allergens: ['peanut'], budget_inr: null, max_eta: null, spice: null, min_rating: null })
    expect(next.options).toEqual([])
    expect(next.selection_expires_at).toBeNull()
    expect(next.spice_preference).toBeNull()
  })

  it('applies the latest explicit budget and ETA within the active request', () => {
    const first = mergeRequest({ ...base, query: 'noodles', budget_inr: 300, max_eta: 30 }, null, 'Find noodles under INR 300 within 30 minutes.')
    const next = mergeRequest({ ...base, action: 'search', query: 'noodles', budget_inr: 100, max_eta: 10 }, first,
      'Keep noodles. My maximum budget for this order is INR 450. Delivery must be within 45 minutes.')
    expect(next.intent).toMatchObject({ query: 'noodles', budget_inr: 450, max_eta: 45 })
  })

  it('replaces an old full dish name when the user starts a shorter new search', () => {
    const first = mergeRequest({ ...base, query: 'Schezwan Fried Rice (Regular)', restaurant: 'Sweet House 27',
      quoted_price_inr: 184, quantity: 1, budget_inr: 300, max_eta: 30, allergens: ['peanut'] }, null,
    'Add one Schezwan Fried Rice (Regular) from Sweet House 27 under INR 300 within 30 minutes, no peanuts.')
    first.options = [{ restaurant_id: 'R027', dish_id: 'D0668', unit_price_inr: 184, eta_minutes: 25 }]

    const next = mergeRequest({ ...base, query: 'fried rice' }, first, 'Fried rice')
    expect(next.intent).toMatchObject({ query: 'fried rice', restaurant: null, quoted_price_inr: null,
      quantity: null, budget_inr: null, max_eta: null, spice: null, min_rating: null })
    expect(next.options).toEqual([])
    expect(next.selection_expires_at).toBeNull()
  })

  it('merges a partial restaurant correction and keeps the requested dish and limits', () => {
    const first = mergeRequest({ ...base, query: 'Schezwan Fried Rice (Regular)', restaurant: 'Coastal Corner 75',
      quoted_price_inr: 341, quantity: 1, budget_inr: 300, max_eta: 30, allergens: ['peanut'] }, null,
      'Add regular Schezwan rice under 300 within 30 minutes.')
    const corrected = mergeRequest({ ...base, action: 'add', query: 'Sweet House 27', restaurant: 'Sweet House 27' }, first,
      'I said Sweet House 27.')
    expect(corrected.intent).toMatchObject({ query: 'Schezwan Fried Rice (Regular)', restaurant: 'Sweet House 27',
      quoted_price_inr: 341, quantity: 1, budget_inr: 300, max_eta: 30, allergens: ['peanut'] })
  })

  it('clears all active state on an explicit reset', () => {
    const first = mergeRequest({ ...base, query: 'noodles', allergens: ['peanut'], budget_inr: 300 }, null, 'Find noodles under 300, no peanuts.')
    const reset = mergeRequest({ ...base, action: 'clarify' }, first, 'Start over.')
    expect(reset.intent.query).toBeNull()
    expect(reset.intent.allergens).toBeNull()
    expect(reset.intent.budget_inr).toBeNull()
    expect(reset.options).toEqual([])
  })
})
