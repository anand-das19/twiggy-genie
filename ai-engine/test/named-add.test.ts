import { describe, expect, it } from 'vitest'
import { namedAdd } from '../src/named-add.js'

describe('fully specified named addition grammar', () => {
  it.each([
    'Add one Paneer 65 (Regular) from Garden 42 for ₹184 and show my order preview.',
    'Please put one Paneer 65 (Regular) from Garden 42 priced at INR 184 into the cart.',
    'Add exactly one Paneer 65 (Regular) from Garden 42, costing Rs. 184, then preview the order.',
    'Can you add 1 Paneer 65 (Regular) from Garden 42 for 184?',
  ])('interprets the complete command or leaves an interrogative to the model: %s', text => {
    const result = namedAdd(text)
    if (text.endsWith('?')) expect(result).toBeNull()
    else expect(result).toMatchObject({ action: 'add', quantity: 1, query: 'Paneer 65 (Regular)', restaurant: 'Garden 42', quoted_price_inr: 184 })
  })
  it.each([
    'Add the INR 184 one from Garden 42.',
    'Add two combos from Garden 42.',
    'Add Paneer 65 from Garden 42 only if delivery is free.',
    'Add Paneer 65 from Garden 42 without peanuts.',
    'Add Paneer 65 from Garden 42 for ₹184 and confirm the order.',
    'Do not add Paneer 65 from Garden 42 for ₹184.',
    'Add one Paneer 65 from Garden 42 and add one dosa.',
    'Add 21 Paneer 65 from Garden 42.',
    'Add one Paneer 65 from Garden 42 for ₹0.',
  ])('does not preempt an ambiguous, qualified, invalid or multi-action request: %s', text => {
    expect(namedAdd(text)).toBeNull()
  })
})
