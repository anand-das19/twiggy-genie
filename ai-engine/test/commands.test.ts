import { describe, expect, it } from 'vitest'
import { deterministicCommand } from '../src/commands.js'

describe('deterministic commerce commands', () => {
  it.each([
    ['Show me my cart.', { kind: 'view_cart' }],
    ['Preview my order.', { kind: 'preview' }],
    ['Show the order preview.', { kind: 'preview' }],
    ['Show me the order preview.', { kind: 'preview' }],
    ['Track my order.', { kind: 'track_order', order_id: null }],
    ['Cancel the order.', { kind: 'cancel_order', order_id: null }],
    ['Make quantity two.', { kind: 'quantity', mode: 'set', quantity: 2, query: null }],
    ['Set the quantity of Schezwan Fried Rice to 2.', { kind: 'quantity', mode: 'set', quantity: 2, query: 'Schezwan Fried Rice' }],
    ['Add one more of the same noodles.', { kind: 'quantity', mode: 'increase', quantity: 1, query: 'noodles' }],
    ['Add one more and show the preview.', { kind: 'quantity', mode: 'increase', quantity: 1, query: null, preview: true }],
    ['Set noodles quantity to 3, then preview my order.', { kind: 'quantity', mode: 'set', quantity: 3, query: 'noodles', preview: true }],
    ['Increase quantity of noodles by 2.', { kind: 'quantity', mode: 'increase', quantity: 2, query: 'noodles' }],
    ['Decrease noodles by one.', { kind: 'quantity', mode: 'decrease', quantity: 1, query: 'noodles' }],
  ] as const)('recognizes %s', (text, expected) => {
    expect(deterministicCommand(text)).toEqual(expected)
  })

  it('does not treat dish, restaurant, or price numbers as quantity commands', () => {
    expect(deterministicCommand('Add 2 Paneer 65 from Royal Point 3 priced at ₹184.')).toBeNull()
  })

  it('does not parse conditional or vague tracking and cancellation as executable commands', () => {
    expect(deterministicCommand('Maybe track my order tomorrow.')).toBeNull()
    expect(deterministicCommand('Cancel my order if it has not shipped.')).toBeNull()
  })
})
