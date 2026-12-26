import { describe, expect, it } from 'vitest'
import { contextualSelection, userSelection } from '../src/selection-reference.js'
import type { Payloads } from '../src/ports.js'

const restaurant = (id: string, name: string, dishes: Payloads['Dish'][]): Payloads['SearchResult']['matches'][number] => ({
  restaurant: { restaurant_id: id, name, city: 'Delhi', cuisine: 'Indian', rating: 4.2, is_open: true, open_hours: '10:00-23:00' }, eta_minutes: 25, dishes,
})
const dish = (id: string, name: string, price: number): Payloads['Dish'] => ({
  dish_id: id, name, unit_price_inr: price, veg_type: 'veg', jain_friendly: true, prep_minutes: 10,
  allergens: [], spice_level: 2, rating: 4.2, eta_minutes: 25, allowed: true, blocked_reason: null,
})
const matches = [
  restaurant('R027', 'Sweet House 27', [dish('D0656', 'Schezwan Fried Rice', 184), dish('D0668', 'Schezwan Fried Rice (Regular)', 184)]),
  restaurant('R003', 'Royal Point 3', [dish('D0062', 'Schezwan Fried Rice (Regular)', 184), dish('D0072', 'Schezwan Fried Rice (Large)', 240)]),
]

describe('catalogue selection references', () => {
  it('resolves a quoted price and restaurant to one displayed catalogue item', () => {
    expect(contextualSelection('The ₹240 one from Royal Point 3.', matches)).toMatchObject({ position: 4, ambiguous: false })
  })

  it('uses explicit variants and case or punctuation differences', () => {
    expect(contextualSelection('the regular one from sweet house 27', matches)).toMatchObject({ position: 2, ambiguous: false })
    expect(contextualSelection('Schezwan fried-rice (REGULAR) from Royal Point 3', matches)).toMatchObject({ position: 3, ambiguous: false })
    expect(contextualSelection('the large one from Royal Point 3', matches)).toMatchObject({ position: 4, ambiguous: false })
  })

  it('resolves a unique cheapest reference and asks when the price is shared', () => {
    expect(contextualSelection('the cheaper one from Royal Point 3', matches)).toMatchObject({ position: 3, ambiguous: false })
    expect(contextualSelection('the ₹184 one', matches)).toMatchObject({ position: null, ambiguous: true })
  })

  it('does not substitute when a requested displayed variant is absent', () => {
    expect(contextualSelection('the special one from Royal Point 3', matches)).toMatchObject({ position: null, ambiguous: true })
  })

  it('does not read dish, quantity, price, or restaurant numbers as ordinals', () => {
    expect(userSelection('Add 2 Paneer 65 from Royal Point 3 priced at ₹184.')).toEqual({ position: null, conflict: false })
  })
})
