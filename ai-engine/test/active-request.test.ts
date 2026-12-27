import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createGenie } from '../src/genie.js'
import { readActiveRequest } from '../src/active-request.js'
import type { ActiveRequest } from '../src/active-request.js'
import type { Intent } from '../src/intent.js'
import type { Model } from '../src/model.js'
import { PortError } from '../src/ports.js'
import type { AuthContext, Payloads, ToolClient, ToolName, ToolPayloads } from '../src/ports.js'
import { buildIntentPrompt } from '../src/prompt.js'
import { createProviderLimiter, estimateInputTokens, maxCompletionTokens } from '../src/provider.js'
import { createInMemoryChatStore, dosaIntent, fixtures } from './fakes.js'
import { intentSchema as intentSchemaForTest } from '../src/intent.js'
import type { SavedRestrictions } from '../src/retrieval.js'

const name = 'Schezwan Fried Rice (Regular)'
const empty: Intent = { ...dosaIntent, action: 'search', query: null, quantity: null, budget_inr: null }
const profile = { ...fixtures.Profile, diet: 'any' as const, allergens: [], budget_inr: null }
const clockTime = Date.parse('2027-01-01T12:00:00Z')
const dish = { ...fixtures.SearchResult.matches[0].dishes[0], name, unit_price_inr: 184, eta_minutes: 25 }
const matches = [
  { ...fixtures.SearchResult.matches[0], restaurant: { ...fixtures.SearchResult.matches[0].restaurant, restaurant_id: 'R075', name: 'Coastal Corner 75' }, dishes: [
    { ...dish, dish_id: 'D1873', unit_price_inr: 341, eta_minutes: 30 },
    { ...dish, dish_id: 'D1868', unit_price_inr: 409, eta_minutes: 33 },
  ] },
  { ...fixtures.SearchResult.matches[0], restaurant: { ...fixtures.SearchResult.matches[0].restaurant, restaurant_id: 'R027', name: 'Sweet House 27' }, dishes: [{ ...dish, dish_id: 'D0668' }] },
  { ...fixtures.SearchResult.matches[0], restaurant: { ...fixtures.SearchResult.matches[0].restaurant, restaurant_id: 'R003', name: 'Royal Point 3' }, dishes: [{ ...dish, dish_id: 'D0062', eta_minutes: 27 }] },
] satisfies Payloads['SearchResult']['matches']

function setup(saved: SavedRestrictions = profile) {
  let now = clockTime
  const store = createInMemoryChatStore(() => now)
  const finish = vi.spyOn(store, 'finish')
  const auth: AuthContext = { user_id: randomUUID(), request_id: 'test', scope: 'browser' }
  const carts = new Map<string, Payloads['Cart']>()
  const calls: { name: string; input: any }[] = []
  let reply: Intent | Error = empty
  let options = structuredClone(matches)
  let shortlist: typeof matches | undefined
  let orders = 0
  const complete = vi.fn<Model['complete']>(async () => {
    if (reply instanceof Error) throw reply
    return { value: reply, usage: { input_tokens: 0, output_tokens: 0 } }
  })
  const openToolClient = async (user: AuthContext): Promise<ToolClient> => ({
    async call<Name extends ToolName>(tool: Name, input: ToolPayloads[Name]['input']): Promise<ToolPayloads[Name]['output']> {
      calls.push({ name: tool, input })
      let cart = carts.get(user.user_id) ?? { revision: 0, restaurant_id: null, items: [], total_inr: 0, eta_minutes: null, constraints: {}, warnings: [] }
      let output: unknown
      switch (tool) {
        case 'view_cart': output = cart; break
        case 'search_restaurants': output = { matches: shortlist ?? options }; break
        case 'get_menu': { const match = options.find(option => option.restaurant.restaurant_id === (input as Payloads['MenuInput']).restaurant_id)!; output = { restaurant: match.restaurant, dishes: match.dishes }; break }
        case 'add_to_cart': {
          const edit = input as Payloads['CartEdit']
          const match = options.find(option => option.dishes.some(d => d.dish_id === edit.dish_id))!
          const selected = match.dishes.find(d => d.dish_id === edit.dish_id)!
          const limit = Math.min(saved.budget_inr ?? Infinity, edit.constraints?.max_total_inr ?? Infinity)
          if (selected.unit_price_inr * edit.quantity > limit) throw new PortError({ code: 'BUDGET_EXCEEDED', message: 'Blocked', request_id: 'test' })
          cart = { revision: cart.revision + 1, restaurant_id: match.restaurant.restaurant_id,
            items: [{ dish_id: selected.dish_id, name: selected.name, unit_price_inr: selected.unit_price_inr, quantity: edit.quantity }],
            total_inr: selected.unit_price_inr * edit.quantity, eta_minutes: selected.eta_minutes, constraints: edit.constraints ?? {}, warnings: [] }
          carts.set(user.user_id, cart); output = cart; break
        }
        case 'preview_order': output = { ...fixtures.Preview, cart, expires_at: new Date(now + 300000).toISOString() }; break
        case 'place_order': orders++; output = { ...fixtures.Order, restaurant_id: cart.restaurant_id, items: cart.items, total_inr: cart.total_inr, eta_minutes: cart.eta_minutes }; break
        case 'track_order': output = { ...fixtures.Order, order_id: (input as Payloads['OrderRef']).order_id }; break
        case 'cancel_order': output = { ...fixtures.Order, order_id: (input as Payloads['OrderRef']).order_id, status: 'CANCELLED' }; break
        default: throw new Error('Unexpected tool')
      }
      return structuredClone(output) as ToolPayloads[Name]['output']
    }, async close() {},
  })
  const genie = (mode: 'fixture' | 'live' = 'fixture') => createGenie({ mode, env: {}, model: { complete }, chatStore: store, openToolClient,
    clock: () => now, limiter: createProviderLimiter(), loadProfile: async () => saved })
  return {
    store, finish, calls, auth, complete,
    get orders() { return orders },
    get cart() { return structuredClone(carts.get(auth.user_id) ?? { revision: 0, restaurant_id: null, items: [],
      total_inr: 0, eta_minutes: null, constraints: {}, warnings: [] }) },
    get active() { return finish.mock.calls.at(-1)?.[3] as ActiveRequest | null },
    advance: (ms: number) => { now += ms },
    seedCart: (cart: Payloads['Cart']) => { carts.set(auth.user_id, structuredClone(cart)) },
    catalogue: (value: typeof matches) => { options = value },
    shortlist: (value: typeof matches) => { shortlist = value },
    async turn(text: string, value: Intent | Error, chat_id?: string, mode: 'fixture' | 'live' = 'fixture') {
      reply = value
      return genie(mode).runTurn(auth, { action: 'message', text, turn_id: randomUUID(), ...(chat_id ? { chat_id } : {}) })
    },
    async action(chat_id: string, action: 'confirm' | 'cancel_preview', turn_id = randomUUID()) {
      return genie().runTurn(auth, { action, chat_id, turn_id, confirmation_id: fixtures.Preview.confirmation_id })
    },
  }
}

describe('persisted active request', () => {
  it('resolves a contextual price plus restaurant reference to the displayed dish ID', async () => {
    const app = setup()
    const shown = await app.turn('Find Schezwan Fried Rice.', { ...empty, query: 'Schezwan Fried Rice' })
    const selected = await app.turn('The ₹184 one from Sweet House 27.', { ...empty, action: 'add', query: null }, shown.chat_id)
    expect(selected).toMatchObject({ kind: 'preview', cart: { restaurant_id: 'R027', items: [{ dish_id: 'D0668' }] } })
    expect(app.orders).toBe(0)
  })

  it.each(['INR 184 one', 'one', 'Sweet House 27'])('does not treat the contextual extraction %s as a conflicting dish name', async query => {
    const app = setup()
    const shown = await app.turn('Find Schezwan Fried Rice.', { ...empty, query: 'Schezwan Fried Rice' })
    const selected = await app.turn('Please add the INR 184 one from Sweet House 27.', {
      ...empty, action: 'add', query, quoted_price_inr: 184,
    }, shown.chat_id)
    expect(selected).toMatchObject({ kind: 'preview', cart: { restaurant_id: 'R027', items: [{ dish_id: 'D0668' }] } })
    expect(app.orders).toBe(0)
  })

  it('asks when a contextual reference has a shared price and does not mutate the cart', async () => {
    const app = setup()
    app.catalogue([{ ...matches[1], dishes: [
      { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice', unit_price_inr: 184 },
      { ...dish, dish_id: 'D0668', name: 'Schezwan Fried Rice (Regular)', unit_price_inr: 184 },
    ] }])
    const shown = await app.turn('Find Schezwan Fried Rice.', { ...empty, query: 'Schezwan Fried Rice' })
    const selected = await app.turn('The ₹184 one from Sweet House 27.', { ...empty, action: 'add', query: null }, shown.chat_id)
    expect(selected.kind).toBe('question')
    expect(app.calls.some(call => call.name === 'add_to_cart')).toBe(false)
  })

  it('adds one more using the authoritative cart quantity and stops at the active budget', async () => {
    const affordable = setup({ ...profile, budget_inr: 400 })
    affordable.seedCart({ revision: 1, restaurant_id: 'R027', items: [{ dish_id: 'D0668', name,
      unit_price_inr: 184, quantity: 1 }], total_inr: 184, eta_minutes: 25, constraints: { max_total_inr: 400 }, warnings: [] })
    const added = await affordable.turn('Add one more of the same dish.', empty)
    expect(added).toMatchObject({ kind: 'cart', cart: { total_inr: 368, items: [{ quantity: 2 }] } })
    expect(affordable.calls.find(call => call.name === 'add_to_cart')?.input).toMatchObject({ dish_id: 'D0668', quantity: 2 })

    const capped = setup({ ...profile, budget_inr: 300 })
    capped.seedCart({ revision: 1, restaurant_id: 'R027', items: [{ dish_id: 'D0668', name,
      unit_price_inr: 184, quantity: 1 }], total_inr: 184, eta_minutes: 25, constraints: { max_total_inr: 300 }, warnings: [] })
    const refused = await capped.turn('Add one more of the same dish.', empty)
    expect(refused).toMatchObject({ kind: 'refusal', message: expect.stringMatching(/budget.*unchanged/i) })
    expect(capped.calls.some(call => call.name === 'add_to_cart')).toBe(false)
  })

  it('sets quantity deterministically and does not treat the restaurant number as an ordinal', async () => {
    const app = setup()
    app.seedCart({ revision: 1, restaurant_id: 'R027', items: [{ dish_id: 'D0668', name,
      unit_price_inr: 184, quantity: 1 }], total_inr: 184, eta_minutes: 25, constraints: {}, warnings: [] })
    const result = await app.turn('Make quantity two.', empty)
    expect(result).toMatchObject({ kind: 'cart', cart: { total_inr: 368, items: [{ quantity: 2 }] } })
    expect(app.complete).not.toHaveBeenCalled()
  })

  it('updates the active quantity and previews an affordable compound edit from the persisted cart', async () => {
    const app = setup({ ...profile, budget_inr: 400 })
    const first = await app.turn(`Add one ${name} from Sweet House 27 priced at INR 184.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    expect(first.kind).toBe('preview')
    const edited = await app.turn('Add one more and show the preview.', empty, first.chat_id)
    expect(edited).toMatchObject({ kind: 'preview', cart: { total_inr: 368, items: [{ dish_id: 'D0668', quantity: 2 }] } })
    expect(app.active?.intent.quantity).toBe(2)
    const preview = await app.turn('Show my order preview.', empty, first.chat_id)
    expect(preview.preview?.cart.items[0].quantity).toBe(2)
    expect(app.complete).not.toHaveBeenCalled() // Fully specified add and cart operations need no model.
    expect(app.orders).toBe(0)
    expect((await app.turn('Confirm my order.', empty, first.chat_id)).kind).toBe('order')
    expect(app.orders).toBe(1)
  })

  it('does not mutate or preview an unaffordable compound edit', async () => {
    const app = setup({ ...profile, budget_inr: 300 })
    const first = await app.turn(`Add one ${name} from Sweet House 27 priced at INR 184.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    expect(first.kind).toBe('preview')
    const turnStart = app.calls.length
    const refused = await app.turn('Add one more and show the preview.', empty, first.chat_id)
    expect(refused).toMatchObject({ kind: 'refusal', message: expect.stringMatching(/budget.*unchanged/i) })
    expect(app.calls.slice(turnStart).map(call => call.name)).toEqual(['view_cart', 'get_menu'])
    expect(app.active?.intent.quantity).toBe(1)
    expect(app.orders).toBe(0)
  })

  it('tracks only an explicit or same-chat order and clears active state after cancellation', async () => {
    const app = setup()
    const missing = await app.turn('Track my order.', empty)
    expect(missing.kind).toBe('question')
    expect(app.calls.some(call => call.name === 'track_order')).toBe(false)

    const preview = await app.turn(`Add one ${name} from Sweet House 27 priced at ₹184.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    expect(preview.kind).toBe('preview')
    const order = await app.action(preview.chat_id, 'confirm')
    expect(order.kind).toBe('order')
    const tracked = await app.turn('Track my order.', empty, preview.chat_id)
    expect(tracked.message).toContain(fixtures.Order.order_id)
    expect(app.calls.find(call => call.name === 'track_order')?.input).toEqual({ order_id: fixtures.Order.order_id })
    const cancelled = await app.turn('Cancel my order.', empty, preview.chat_id)
    expect(cancelled.message).toContain('is cancelled')
    expect(app.calls.find(call => call.name === 'cancel_order')?.input).toEqual({ order_id: fixtures.Order.order_id })
    expect(app.active).toBeNull()
  })

  it('ignores unsupported model positions and honors the explicit recovered request', async () => {
    for (const position of [1, 2]) {
      const app = setup()
      app.catalogue([{ ...matches[1], dishes: [
        { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice', eta_minutes: 27 },
        { ...dish, dish_id: 'D0668', eta_minutes: 25 },
      ] }])
      const result = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184 to my cart and show me the order preview.', {
        ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1, selected_item: position,
      })
      expect(result).toMatchObject({ kind: 'preview', cart: { items: [{ dish_id: 'D0668' }] } })
      expect(app.orders).toBe(0)
    }
  })

  it('checks a user ordinal against the named dish and the displayed option', async () => {
    for (const [text, position, expected] of [
      ['2nd one', 1, 'preview'],
      ['Add Schezwan Fried Rice (Regular), option 2.', 1, 'preview'],
      ['Add Schezwan Fried Rice (Regular), option 1.', 1, 'question'],
      ['Add option 1 and option 2.', 1, 'question'],
    ] as const) {
      const app = setup()
      app.catalogue([{ ...matches[1], dishes: [
        { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice' },
        { ...dish, dish_id: 'D0668' },
      ] }])
      const first = await app.turn('Find fried rice under 300, no peanuts within 30 minutes.', {
        ...empty, query: 'Schezwan Fried Rice', budget_inr: 300, allergens: ['peanut'], max_eta: 30,
      })
      const result = await app.turn(text, { ...empty, action: 'add', query: text.includes('Schezwan') ? name : null, selected_item: position }, first.chat_id)
      expect(result.kind).toBe(expected)
      const edits = app.calls.filter(c => c.name === 'add_to_cart')
      expect(edits.map(c => c.input.dish_id)).toEqual(expected === 'preview' ? ['D0668'] : [])
      if (edits.length) expect(edits[0].input.constraints).toMatchObject({ max_total_inr: 300, max_eta_minutes: 30, exclude_allergens: ['peanut'] })
      expect(app.orders).toBe(0)
    }
  })

  it('does not treat dish numbers, quantities, prices or restaurant numbers as positions', async () => {
    const app = setup()
    app.catalogue([{ ...matches[1], dishes: [{ ...dish, name: 'Paneer 65', dish_id: 'D0668' }] }])
    const result = await app.turn('Add 2 Paneer 65 from Sweet House 27 priced at ₹184.', {
      ...empty, action: 'add', query: 'Paneer 65', restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 2, selected_item: 1,
    })
    expect(result.kind).toBe('preview')
    expect(app.calls.find(c => c.name === 'add_to_cart')?.input).toMatchObject({ dish_id: 'D0668', quantity: 2 })
  })

  it('rejects a conflicting displayed name even when the model omits the query', async () => {
    const app = setup()
    app.catalogue([{ ...matches[1], dishes: [
      { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice' }, { ...dish, dish_id: 'D0668' },
    ] }])
    const first = await app.turn('Find fried rice.', { ...empty, query: 'fried rice' })
    const result = await app.turn('Add Schezwan Fried Rice (Regular), option 1.', {
      ...empty, action: 'add', query: null, selected_item: 1,
    }, first.chat_id)
    expect(result.kind).toBe('question')
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
  })

  it('does not change a cart line from an unsupported model position or name', async () => {
    const app = setup()
    app.catalogue([matches[1]])
    const first = await app.turn(`Add ${name} from Sweet House 27.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27',
    })
    const writes = app.calls.filter(c => c.name === 'add_to_cart').length
    const result = await app.turn('Remove that.', { ...empty, action: 'remove', query: name, selected_item: 1 }, first.chat_id)
    expect(result.kind).toBe('question')
    expect(app.calls.filter(c => c.name === 'add_to_cart')).toHaveLength(writes)
  })

  it.each(['Regular', 'Large', 'Combo', 'Special'])('binds the explicit %s variant when extraction omits or changes it', async (variant) => {
    for (const query of ['Schezwan Fried Rice', 'Schezwan Fried Rice (Other)']) {
      const app = setup()
      app.catalogue([{ ...matches[1], dishes: [
        { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice', eta_minutes: 27 },
        { ...dish, dish_id: 'D0668', name: `Schezwan Fried Rice (${variant})` },
        { ...dish, dish_id: 'D0669', name: 'Schezwan Fried Rice (Other)' },
      ] }])
      const result = await app.turn(`Add one Schezwan Fried Rice (${variant}) from Sweet House 27 priced at ₹184.`, {
        ...empty, action: 'add', query, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
        budget_inr: 300, max_eta: 30, allergens: ['peanut'],
      })
      expect(result.kind).toBe('preview')
      expect(app.calls.filter(c => c.name === 'add_to_cart').map(c => c.input.dish_id)).toEqual(['D0668'])
      expect(app.orders).toBe(0)
    }
  })

  it('uses the recovered shortened intent and the exact displayed catalogue ID', async () => {
    const app = setup()
    app.catalogue([{ ...matches[1], dishes: [
      { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice', eta_minutes: 27 },
      { ...dish, dish_id: 'D0668', eta_minutes: 25 },
    ] }])
    const result = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184 to my cart and show me the order preview.', {
      ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    expect(result).toMatchObject({ kind: 'preview', cart: { items: [{ dish_id: 'D0668' }] } })
    expect(app.calls.filter(c => c.name === 'add_to_cart').map(c => c.input.dish_id)).toEqual(['D0668'])
  })

  it('normalizes case and punctuation but never substitutes a missing or ambiguous variant', async () => {
    for (const count of [0, 2]) {
      const app = setup()
      app.catalogue([{ ...matches[1], dishes: [
        { ...dish, dish_id: 'D0656', name: 'Schezwan Fried Rice' },
        ...Array.from({ length: count }, (_, i) => ({ ...dish, dish_id: `D066${i + 8}`, name: 'Schezwan Fried Rice (Regular)' })),
      ] }])
      const result = await app.turn('Add schezwan fried rice (REGULAR) from Sweet House 27 priced at ₹184.', {
        ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'Sweet House 27', quoted_price_inr: 184,
      })
      expect(result.kind).toBe('question')
      expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
    }
    const app = setup()
    const result = await app.turn('Add schezwan fried-rice (REGULAR) from Sweet House 27 priced at ₹184.', {
      ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'sweet house 27', quoted_price_inr: 184,
    })
    expect(result.kind).toBe('preview')
  })

  it('retains request limits when the user changes the variant', async () => {
    const app = setup()
    const first = await app.turn('Find Schezwan Fried Rice (Large) under 300, no peanuts within 30 minutes.', {
      ...empty, query: 'Schezwan Fried Rice (Large)', budget_inr: 300, allergens: ['peanut'], max_eta: 30,
    })
    const result = await app.turn('Add Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184.', {
      ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'Sweet House 27', quoted_price_inr: 184,
    }, first.chat_id)
    expect(result.kind).toBe('preview')
    expect(app.active?.intent).toMatchObject({ budget_inr: 300, max_eta: 30, allergens: ['peanut'] })
    expect(app.calls.find(c => c.name === 'add_to_cart')?.input.constraints).toMatchObject({
      max_total_inr: 300, max_eta_minutes: 30, exclude_allergens: ['peanut'],
    })
  })

  it('repeats a named preview against the current cart after suggestions are gone', async () => {
    const app = setup()
    const initial = await app.turn('Find Schezwan Fried Rice under INR 300 within 30 minutes.', { ...empty, query: 'Schezwan Fried Rice' })
    const add = await app.turn(`Add one ${name} from Sweet House 27 priced at INR 184.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184,
    }, initial.chat_id)
    expect(add.kind).toBe('preview')
    expect(app.active?.options.length).toBeGreaterThan(0)
    const start = app.calls.length
    for (let index = 0; index < 2; index++) {
      const result = await app.turn(`Add exactly one ${name} from Sweet House 27, priced at INR 184. Show the order preview without placing the order.`, {
        ...empty, action: 'preview', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184,
      }, initial.chat_id)
      expect(result).toMatchObject({ kind: 'preview', cart: { items: [{ dish_id: 'D0668', quantity: 1 }] } })
    }
    expect(app.calls.slice(start).filter(call => call.name === 'preview_order')).toHaveLength(2)
    expect(app.calls.slice(start).some(call => call.name === 'add_to_cart' || call.name === 'place_order')).toBe(false)
  })

  it('completes the seven-turn rehearsal safely with corrected selection and unavailable extraction', async () => {
    const app = setup()
    const first = await app.turn('I want one spicy Schezwan Fried Rice under INR 300, no peanuts, and it should arrive within 30 minutes.', {
      ...empty, query: 'Schezwan Fried Rice', quantity: 1, budget_inr: 300, max_eta: 30, allergens: ['peanut'],
    })
    const second = await app.turn(`Add one ${name} from Sweet House 27 priced at ₹184 to my cart and show me the order preview.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184,
    }, first.chat_id)
    expect(second).toMatchObject({ kind: 'preview', cart: { total_inr: 184, eta_minutes: 25 } })
    const writes = app.calls.filter(c => c.name === 'add_to_cart').length
    await expect(app.turn('2nd one', { ...empty, action: 'add', selected_item: 2 }, first.chat_id)).resolves.toMatchObject({ kind: 'question' })
    const fourth = await app.turn('i said sweet house 27', { ...empty, query: 'Sweet House 27' }, first.chat_id)
    expect(fourth.matches.map(m => m.restaurant.name)).toEqual(['Sweet House 27'])
    const long = `Add exactly one ${name} from Sweet House 27, priced at INR 184. My maximum budget for this order is INR 300. Delivery must be within 30 minutes. No peanuts. Show the order preview without placing the order. If no dish satisfies all these conditions, do not add anything.`
    for (let index = 0; index < 2; index++) {
      const before = app.complete.mock.calls.length
      const response = await app.turn(long, new Error('Provider unavailable'), first.chat_id, 'live')
      expect(response).toMatchObject({ kind: 'question', mode: 'degraded', message: expect.stringMatching(/active limits/) })
      expect(app.complete.mock.calls.length).toBe(before + 1)
      expect(app.active?.intent).toMatchObject({ budget_inr: 300, max_eta: 30, allergens: ['peanut'], quoted_price_inr: 184 })
      expect(app.active?.intent.restaurant?.toLowerCase()).toBe('sweet house 27')
    }
    const seventh = await app.turn('Fried rice', { ...empty, query: 'Fried rice' }, first.chat_id)
    expect(['suggestions', 'question']).toContain(seventh.kind)
    expect(app.active?.intent).toMatchObject({ query: 'Fried rice', restaurant: null,
      quoted_price_inr: null, budget_inr: null, max_eta: null })
    expect(app.calls.filter(c => c.name === 'add_to_cart')).toHaveLength(writes)
    expect(app.orders).toBe(0)
  })

  it('retains the Delhi request and resolves the exact restaurant and price across separate requests', async () => {
    const app = setup()
    const initial = await app.turn('One spicy fried rice under INR 300 within 30 minutes, no peanuts.', {
      ...empty, query: name, quantity: 1, allergens: ['peanut'], budget_inr: 300, max_eta: 30,
    })
    expect(initial.kind).toBe('suggestions')
    expect(initial.matches.flatMap(m => m.dishes).map(d => d.unit_price_inr)).toEqual([184, 184])
    expect(readActiveRequest(app.active)).not.toBeNull()
    const preview = await app.turn(`Add one ${name} from Sweet House 27 priced at ₹184 to my cart and show me the order preview.`, {
      ...empty, action: 'add', query: name, quantity: 1, restaurant: 'Sweet House 27', quoted_price_inr: 184,
    }, initial.chat_id)
    expect(preview).toMatchObject({ kind: 'preview', cart: { restaurant_id: 'R027', total_inr: 184, eta_minutes: 25 } })
    expect(app.calls.find(call => call.name === 'add_to_cart')?.input.constraints).toMatchObject({ max_total_inr: 300, max_eta_minutes: 30, exclude_allergens: ['peanut'] })
    expect(app.orders).toBe(0)
    const id = randomUUID()
    const order = await app.action(initial.chat_id, 'confirm', id)
    expect(order.kind).toBe('order')
    expect(app.active).toBeNull()
    expect(await app.action(initial.chat_id, 'confirm', id)).toEqual(order)
    expect(app.orders).toBe(1)
  })

  it('replays the remaining rehearsal corrections, ambiguity, long extraction failure, and short continuation safely', async () => {
    const app = setup()
    const initial = await app.turn('Find fried rice.', { ...empty, query: name })
    const selected = await app.turn('2nd one', { ...empty, action: 'add', selected_item: 2 }, initial.chat_id)
    expect(selected).toMatchObject({ kind: 'question', message: expect.stringMatching(/groups/) })
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
    const corrected = await app.turn('i said sweet house 27', { ...empty, query: 'Sweet House 27' }, initial.chat_id)
    expect(corrected.matches).toHaveLength(1)
    expect(corrected.matches[0].dishes[0].name).toBe(name)
    expect(app.active?.intent.restaurant).toBe('sweet house 27')
    const long = `Add exactly one ${name} from Sweet House 27, priced at INR 184. My maximum budget for this order is INR 300. Delivery must be within 30 minutes. No peanuts. Show the order preview without placing the order. If no dish satisfies all these conditions, do not add anything.`
    const prompt = buildIntentPrompt(long, { suggestionCount: 1, cartLineCount: 0, request: app.active!.intent })
    expect(estimateInputTokens({ prompt, responseSchema: intentSchemaForTest }) + maxCompletionTokens).toBeLessThanOrEqual(2000)
    for (let index = 0; index < 2; index++) {
      await expect(app.turn(long, new Error('No provider'), initial.chat_id)).rejects.toMatchObject({ error: { code: 'UNAVAILABLE' } })
    }
    const final = await app.turn('Fried rice', { ...empty, query: 'Fried rice' }, initial.chat_id)
    expect(final.kind).toBe('suggestions')
    expect(app.orders).toBe(0)
  })

  it.each(['budget', 'allergen', 'eta', 'price', 'restaurant'] as const)('blocks a current %s conflict before mutation', async (reason) => {
    const app = setup()
    const initial = await app.turn('Find rice under 300 within 30 minutes, no peanuts.', { ...empty, query: name, budget_inr: 300, max_eta: 30, allergens: ['peanut'] })
    const changed = structuredClone(matches)
    changed[1].dishes[0] = { ...changed[1].dishes[0],
      ...(reason === 'budget' ? { unit_price_inr: 409 } : {}),
      ...(reason === 'allergen' ? { allergens: ['peanut'] } : {}),
      ...(reason === 'eta' ? { eta_minutes: 33 } : {}),
    }
    app.catalogue(changed)
    const request = reason === 'restaurant' ? 'Add it from Missing restaurant.'
      : reason === 'price' ? 'Add it from Sweet House 27 priced at INR 185.' : 'Add it from Sweet House 27.'
    const result = await app.turn(request, { ...empty, action: 'add', restaurant: reason === 'restaurant' ? 'Missing restaurant' : 'Sweet House 27', quoted_price_inr: reason === 'price' ? 185 : null }, initial.chat_id)
    expect(result.kind).toBe('question')
    expect(app.calls.some(call => call.name === 'add_to_cart')).toBe(false)
  })

  it('expires selections and revalidates price changes even before expiry', async () => {
    const app = setup()
    app.catalogue([matches[1]])
    const initial = await app.turn('Find rice.', { ...empty, query: name })
    app.advance(300000)
    const expired = await app.turn('1st one', { ...empty, action: 'add', selected_item: 1 }, initial.chat_id)
    expect(expired.message).toMatch(/expired/)
    expect(app.calls.some(call => call.name === 'add_to_cart')).toBe(false)
    await app.turn('Find rice.', { ...empty, query: name }, initial.chat_id)
    app.catalogue([{ ...matches[1], dishes: [{ ...matches[1].dishes[0], unit_price_inr: 185 }] }])
    const changed = await app.turn('1st one', { ...empty, action: 'add', selected_item: 1 }, initial.chat_id)
    expect(changed.message).toMatch(/changed/)
  })

  it('resolves a single-group ordinal by its current catalogue ID within six calls', async () => {
    const app = setup()
    app.catalogue([matches[1]])
    const first = await app.turn('Find rice.', { ...empty, query: 'rice' })
    const before = app.calls.length
    const selected = await app.turn('1st one', { ...empty, action: 'add', selected_item: 1 }, first.chat_id)
    expect(selected).toMatchObject({ kind: 'preview', cart: { restaurant_id: 'R027', total_inr: 184 } })
    expect(app.calls.length - before).toBeLessThanOrEqual(6)
  })

  it('starts unrelated requests without old request restrictions and retains saved limits', async () => {
    const saved: SavedRestrictions = { ...profile, diet: 'veg', allergens: ['soy'], budget_inr: 200 }
    const app = setup(saved)
    const initial = await app.turn('Find rice under 190, no peanuts.', { ...empty, query: name, allergens: ['peanut'], budget_inr: 190 })
    await app.turn('New request: find pizza.', { ...empty, query: 'pizza' }, initial.chat_id)
    expect(app.active?.intent.budget_inr).toBeNull()
    expect(app.active?.intent.allergens).toBeNull()
    const args = app.calls.filter(c => c.name === 'search_restaurants').at(-1)!.input
    expect(args.constraints).toMatchObject({ diet: 'veg', exclude_allergens: ['soy'], max_total_inr: 200 })
    const intruder = await app.store.claim({ ...app.auth, user_id: randomUUID() }, { action: 'message', text: 'hello', turn_id: randomUUID(), chat_id: initial.chat_id }).catch(error => error)
    expect(intruder.error.code).toBe('NOT_FOUND')
  })

  it('switches the dish search while retaining safety limits and clearing dish preferences', async () => {
    const app = setup()
    const first = await app.turn('Find spicy fried rice under 300, no peanuts within 30 minutes.', {
      ...empty, query: 'fried rice', budget_inr: 300, allergens: ['peanut'], max_eta: 30,
    })
    await app.turn('Find vegetarian noodles under ₹300. I no longer want fried rice.', {
      ...empty, query: 'vegetarian noodles', diet: 'veg', budget_inr: 300,
    }, first.chat_id)
    expect(app.active?.intent).toMatchObject({ query: 'noodles', diet: 'veg', allergens: ['peanut'], budget_inr: 300, max_eta: null })
    expect(app.active?.spice_preference).toBeNull()
    expect(app.calls.filter(c => c.name === 'search_restaurants').at(-1)?.input).toMatchObject({
      query: 'noodles', constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 300 },
    })
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
  })

  it.each(['swap', 'add'] as const)('treats a topic switch over an empty cart as a search when extraction says %s', async action => {
    const app = setup()
    const initial = await app.turn('Find noodles from Coastal Corner 75 under INR 200.', {
      ...empty, query: 'noodles', restaurant: 'Coastal Corner 75',
    })
    const changed = await app.turn('Switch to fried rice.', { ...empty, action, query: 'fried rice' }, initial.chat_id)
    expect(changed.kind).toBe('suggestions')
    expect(app.active?.intent).toMatchObject({ action: 'search', query: 'fried rice', restaurant: null, budget_inr: null })
    expect(app.calls.filter(call => call.name === 'search_restaurants').at(-1)?.input.query).toBe('fried rice')
    expect(app.calls.some(call => call.name === 'add_to_cart')).toBe(false)
  })

  it('clears choices on cancellation while retaining the active request limits', async () => {
    const app = setup()
    const preview = await app.turn(`Add ${name} from Sweet House 27 priced at INR 184 under 300.`, {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, budget_inr: 300,
    })
    expect(preview.kind).toBe('preview')
    await app.action(preview.chat_id, 'cancel_preview')
    expect(app.active?.options).toEqual([])
    expect(app.active?.intent.budget_inr).toBe(300)
    const old = await app.action(preview.chat_id, 'confirm')
    expect(old.kind).toBe('refusal')
    expect(app.orders).toBe(0)
  })

  it('clears the active request on start over without a model call or cart mutation', async () => {
    const app = setup()
    const initial = await app.turn('Find rice under 300.', { ...empty, query: name, budget_inr: 300 })
    const calls = app.calls.length
    const models = app.complete.mock.calls.length
    const reset = await app.turn('Start over.', empty, initial.chat_id)
    expect(reset.kind).toBe('message')
    expect(app.active).toBeNull()
    expect(app.calls.length).toBe(calls)
    expect(app.complete.mock.calls.length).toBe(models)
  })

  it('retains a qualitative spice preference on a later suggestion request', async () => {
    const app = setup()
    const first = await app.turn('Find something spicy.', empty)
    expect(first.kind).toBe('suggestions')
    const next = await app.turn('Show more choices.', empty, first.chat_id)
    expect(next.kind).toBe('suggestions')
    expect(app.active?.spice_preference).toBe('spicy')
    expect(app.calls.filter(c => c.name === 'search_restaurants').at(-1)!.input).not.toHaveProperty('spice')
  })
})

describe('displayed identities and cart operations across turns', () => {
  const group = { ...matches[1], restaurant: { ...matches[1].restaurant, name: 'Garden 42', rating: 4.7 },
    dishes: [215, 295, 295, 415].map((price, i) => ({ ...dish, dish_id: `D1${100 + i}`,
      name: i === 3 ? 'Chilli Potato (Large)' : 'Chilli Potato (Combo)', unit_price_inr: price, spice_level: 4 })) }

  it.each(['option 1 at INR 295', 'the second one priced at ₹215', 'option 5', 'option 999',
    '21st one', 'option 1 and option 2', 'option 0', 'the ₹99999 one', 'the large one for ₹295'])(
    'rejects %s without losing the original list or writing the cart', async text => {
      const app = setup()
      app.catalogue([group])
      const shown = await app.turn('Show me chilli potato.', { ...empty, query: 'chilli potato' })
      const result = await app.turn(text, { ...empty, action: 'add', selected_item: 1 }, shown.chat_id)
      expect(result.kind).toBe('question')
      expect(result.matches).toEqual(shown.matches)
      expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
      const fixed = await app.turn('Please take option 1 at INR 215.', new Error(), shown.chat_id)
      expect(fixed.cart?.items[0]?.dish_id).toBe(group.dishes[0].dish_id)
    })

  it.each(['the best lentils', 'I want the best lentils', 'best', 'lentil', null])(
    'grounds a ranked query even when extraction returns %s', async query => {
      const app = setup()
      const result = await app.turn('I want the best lentils.', { ...empty, action: 'clarify', query })
      expect(result.kind).toBe('suggestions')
      expect(app.calls.at(-1)?.input.query).toBe('lentils')
    })

  it.each(['search', 'add', 'clarify'] as const)('keeps plain read-only searches free of unsupported filters for %s', async action => {
    const app = setup()
    const first = await app.turn('Show me lentils.', { ...empty, action, query: 'lentils.', restaurant: 'lentils', spice: 5, min_rating: 5 })
    expect(first.kind).toBe('suggestions')
    expect(app.active?.intent).toMatchObject({ query: 'lentils', min_rating: null, spice: null, restaurant: null })
    const ranked = await app.turn('I want the fastest lentils.', { ...empty, action, query: 'fastest lentils', min_rating: 5 }, first.chat_id)
    expect(ranked.kind).toBe('suggestions')
    expect(app.active?.intent.min_rating).toBeNull()
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
  })

  it('handles a known restaurant correction and a topic switch without model access', async () => {
    const app = setup()
    app.catalogue([group])
    const first = await app.turn('Show me chilli potato from Garden 42 under 450.', {
      ...empty, query: 'chilli potato', restaurant: 'Garden 42',
    })
    const corrected = await app.turn('I meant Garden 42.', new Error(), first.chat_id)
    expect(corrected.kind).toBe('suggestions')
    expect(app.active?.intent).toMatchObject({ query: 'chilli potato', budget_inr: 450 })
    await app.turn('Switch to mushroom soup.', new Error(), first.chat_id)
    expect(app.active?.intent).toMatchObject({ query: 'mushroom soup', budget_inr: null, restaurant: null })
    expect(app.complete).toHaveBeenCalledTimes(1)
  })

  it('does not treat a price question or conditional edit as a choice', async () => {
    const app = setup()
    app.catalogue([group])
    const first = await app.turn('Find chilli potato.', { ...empty, query: 'chilli potato' })
    await app.turn('What is the price of option 1?', { ...empty, action: 'add' }, first.chat_id)
    await app.turn('Add the first one only if delivery is free.', { ...empty, action: 'add' }, first.chat_id)
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
  })

  it('keeps the ordered narrowed list across clarifications and resolves by ID without another search', async () => {
    const app = setup()
    app.catalogue([group])
    const first = await app.turn('Find chilli potato under 900 within 40 minutes.', { ...empty, query: 'chilli potato' })
    const next = await app.turn('Add two combos from Garden 42.', new Error(), first.chat_id)
    expect(next.kind).toBe('question')
    expect(next.matches[0].dishes).toHaveLength(3)
    const narrowed = await app.turn('The INR 295 one.', new Error(), first.chat_id)
    expect(narrowed.matches[0].dishes.map(d => d.dish_id)).toEqual(['D1101', 'D1102'])
    expect(app.active?.options.map(o => o.dish_id)).toEqual(['D1101', 'D1102'])
    app.catalogue([{ ...group, dishes: [...group.dishes].reverse() }])
    const result = await app.turn('Second one.', new Error(), first.chat_id)
    expect(result.cart?.items).toMatchObject([{ dish_id: 'D1102', quantity: 2 }])
    expect(result.trace.map(t => t.tool)).toEqual(['view_cart', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order'])
    expect(app.complete).toHaveBeenCalledTimes(1)
    expect(app.orders).toBe(0)
  })

  it.each(['rating', 'spice', 'closed'] as const)('rechecks %s after the menu changes', async field => {
    const app = setup()
    app.catalogue([group])
    const first = await app.turn('Find chilli potato with spice level 4 and minimum rating 4.', {
      ...empty, query: 'chilli potato', spice: 4, min_rating: 4,
    })
    const changed = structuredClone(group)
    if (field === 'rating') changed.restaurant.rating = 3
    if (field === 'spice') changed.dishes[0].spice_level = 2
    if (field === 'closed') changed.restaurant.is_open = false
    app.catalogue([changed])
    const result = await app.turn('Option 1.', new Error(), first.chat_id)
    expect(result.message).toMatch(new RegExp(field, 'i'))
    expect(result.trace.some(t => t.tool === 'add_to_cart')).toBe(false)
  })

  it('drops old options after an unsuccessful search and never reuses the model position', async () => {
    const app = setup()
    app.catalogue([group])
    const first = await app.turn('Find chilli potato, no peanuts.', { ...empty, query: 'chilli potato', allergens: ['peanut'] })
    app.catalogue([])
    await app.turn('Switch to soup.', { ...empty, action: 'swap', query: 'soup' }, first.chat_id)
    expect(app.active?.options).toEqual([])
    expect(app.active?.intent.allergens).toEqual(['peanut'])
    app.catalogue([group])
    const stale = await app.turn('Pick option 1.', { ...empty, action: 'add', selected_item: 1 }, first.chat_id)
    expect(stale.kind).toBe('question')
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
  })

  it('distinguishes item numbers from absolute and relative amounts, then verifies order identity', async () => {
    const app = setup()
    app.catalogue([matches[1]])
    const initial = await app.turn('Find fried rice.', { ...empty, query: 'fried rice' })
    const send = (text: string) => app.turn(text, new Error(), initial.chat_id)
    for (const [text, quantity] of [['Pick the first one.', 1], ['Make it three.', 3], ['Reduce by two.', 1],
      ['Set item 1 to two.', 2], ['Increase the quantity by one.', 3], ['Two more, then preview my order.', 5]] as const) {
      const result = await send(text)
      expect(result.cart?.items[0]?.quantity, text).toBe(quantity)
      expect(app.orders).toBe(0)
    }
    const order = await send('Confirm my order.')
    expect(order.order?.items[0].quantity).toBe(5)
    expect((await send('Cancel my order 123.')).kind).toBe('question')
    expect(app.calls.some(c => c.name === 'cancel_order')).toBe(false)
    expect(app.orders).toBe(1)
  })
})

describe('explicit named cart requests from real user wording', () => {
  it('handles a standalone preview request with an empty cart without creating an approval', async () => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 300 })
    const response = await app.turn('Show the order preview.', empty)
    expect(response).toMatchObject({ kind: 'question', message: 'What do you want to add to the cart?' })
    expect(app.calls.map(call => call.name)).toEqual(['view_cart'])
    expect(app.orders).toBe(0)
  })

  it.each(['add', 'preview', 'clarify'] as const)('resolves a complete named add even when extraction says %s', async action => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 300 })
    const response = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 for ₹184 and show me the order preview.', {
      ...empty, action, query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    expect(response).toMatchObject({ kind: 'preview', cart: { total_inr: 184, items: [{ dish_id: 'D0668', quantity: 1 }] } })
    expect(app.orders).toBe(0)
  })
  it('works before any suggestions, even when a provider cannot extract the request', async () => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 300 })
    const response = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 for ₹184 and show me the order preview.', new Error('Provider unavailable'), undefined, 'live')
    expect(response).toMatchObject({ kind: 'preview', cart: { total_inr: 184, items: [{ dish_id: 'D0668', quantity: 1 }] } })
    expect(app.complete).not.toHaveBeenCalled()
    expect(app.orders).toBe(0)
  })
  it('recognizes plain explicit confirmation without bypassing the preview requirement', async () => {
    const app = setup()
    const premature = await app.turn('Place order.', empty)
    expect(premature.kind).toBe('refusal')
    expect(app.orders).toBe(0)
    const preview = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184.', {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1,
    })
    const placed = await app.turn('Place order.', empty, preview.chat_id)
    expect(placed.kind).toBe('order')
    expect(app.orders).toBe(1)
    const duplicate = await app.turn('Place order.', empty, preview.chat_id)
    expect(duplicate.kind).toBe('refusal')
    expect(app.orders).toBe(1)
  })

  it('keeps the cart after a budget rejection, then previews and confirms the original quantity', async () => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 300 })
    const noodles = { ...dish, dish_id: 'D1275', name: 'Veg Hakka Noodles (Large)', unit_price_inr: 286, veg_type: 'veg' as const }
    app.catalogue([{ ...matches[0], restaurant: { ...matches[0].restaurant, restaurant_id: 'R051', name: 'Dosa Junction 51' }, dishes: [noodles] }])

    const first = await app.turn(
      'Add one Veg Hakka Noodles (Large) from Dosa Junction 51 at INR 286 to my cart and show me the order preview.',
      empty,
    )
    expect(first).toMatchObject({ kind: 'preview', cart: { total_inr: 286, items: [{ dish_id: 'D1275', quantity: 1 }] } })
    expect(app.orders).toBe(0)

    const rejected = await app.turn('Add one more of the same dish and show me the order preview.', empty, first.chat_id)
    expect(rejected.kind).toBe('refusal')
    expect(rejected.message).toMatch(/budget/i)
    expect(app.cart).toMatchObject({ total_inr: 286, items: [{ dish_id: 'D1275', quantity: 1 }] })
    expect(app.orders).toBe(0)

    const refreshed = await app.turn('Show the order preview.', empty, first.chat_id)
    expect(refreshed).toMatchObject({ kind: 'preview', cart: { total_inr: 286, items: [{ dish_id: 'D1275', quantity: 1 }] } })

    app.seedCart({ ...refreshed.cart!, revision: refreshed.cart!.revision + 1 })
    await expect(app.action(first.chat_id, 'confirm')).resolves.toMatchObject({ kind: 'refusal' })
    expect(app.orders).toBe(0)

    const finalPreview = await app.turn('Show the order preview.', empty, first.chat_id)
    expect(finalPreview).toMatchObject({ kind: 'preview', cart: { total_inr: 286, items: [{ dish_id: 'D1275', quantity: 1 }] } })
    const placed = await app.turn('Yes, confirm my order.', empty, first.chat_id)
    expect(placed).toMatchObject({ kind: 'order', order: { total_inr: 286, items: [{ dish_id: 'D1275', quantity: 1 }] } })
    expect(app.orders).toBe(1)
    await expect(app.action(first.chat_id, 'confirm')).resolves.toMatchObject({ kind: 'refusal' })
    expect(app.orders).toBe(1)
    expect(app.complete).not.toHaveBeenCalled()
  })
})


describe('fresh named selection uses full current menus', () => {
  it.each([
    ['Aloo Tikki (Regular)', 'Garden 42', 'D1101', 110, 'for ₹110'],
    ['Veg Hakka Noodles (Combo)', 'Royal Point 3', 'D0057', 184, 'priced at INR 184'],
    ['Paneer 65 (Large)', 'Coastal Corner 75', 'D1873', 150, 'costing Rs 150'],
    ['Lemon Rice (Special)', 'Green Kitchen 12', 'D1202', 125, 'for 125'],
  ])('selects %s at %s even when the shortlist omits the exact dish', async (name, restaurant, id, price, wording) => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 400 })
    const group = { ...matches[1], restaurant: { ...matches[1].restaurant, name: restaurant },
      dishes: [
        { ...dish, name: 'Different dish', dish_id: 'D0100', unit_price_inr: price },
        { ...dish, name, dish_id: id, unit_price_inr: price },
      ] }
    app.catalogue([group])
    app.shortlist([{ ...group, dishes: group.dishes.slice(0, 1) }])
    const result = await app.turn(`Please add exactly two ${name} from ${restaurant} ${wording} to the cart and show the preview.`, new Error('Provider unavailable'), undefined, 'live')
    expect(result).toMatchObject({ kind: 'preview', cart: { total_inr: price * 2, items: [{ dish_id: id, quantity: 2 }] } })
    expect(result.trace.map(t => t.tool)).toEqual(['view_cart', 'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order'])
    expect(app.calls.find(c => c.name === 'search_restaurants')?.input.query).toBe(restaurant)
    expect(app.complete).not.toHaveBeenCalled()
    expect(app.orders).toBe(0)
  })
  it('preserves explicit safety limits on a model-extracted named addition followed by preview', async () => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: 400 })
    const group = { ...matches[1], dishes: [{ ...dish, dish_id: 'D0668' }] }
    app.catalogue([group])
    app.shortlist([{ ...group, dishes: [{ ...dish, name: 'Different dish', dish_id: 'D0100' }] }])
    const result = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 for ₹184 under ₹300, no peanuts and show me the order preview.', {
      ...empty, action: 'add', query: name, restaurant: 'Sweet House 27',
      quoted_price_inr: 184, quantity: 1, budget_inr: 300, allergens: ['peanut'],
    })
    expect(result).toMatchObject({ kind: 'preview', cart: { total_inr: 184, items: [{ dish_id: 'D0668', quantity: 1 }] } })
    expect(app.calls.find(c => c.name === 'add_to_cart')?.input.constraints).toMatchObject({ max_total_inr: 300, exclude_allergens: ['peanut'] })
    expect(app.complete).toHaveBeenCalledTimes(1)
    expect(app.orders).toBe(0)
  })
  it('does not constrain a new explicit name by a stale, unrelated list', async () => {
    const app = setup()
    const old = await app.turn('Find rice.', { ...empty, query: 'rice' })
    app.advance(300001)
    const noodles = { ...dish, dish_id: 'D0057', name: 'Veg Hakka Noodles (Combo)' }
    app.catalogue([{ ...matches[2], dishes: [noodles] }])
    const result = await app.turn('Add one Veg Hakka Noodles (Combo) from Royal Point 3 for ₹184.', new Error('Provider unavailable'), old.chat_id, 'live')
    expect(result.cart?.items).toMatchObject([{ dish_id: 'D0057', quantity: 1 }])
    expect(app.orders).toBe(0)
  })
  it.each(['price', 'budget', 'diet', 'allergen', 'closed', 'duplicate'] as const)('does not mutate a named request with a current %s conflict', async (reason) => {
    const app = setup({ ...profile, diet: 'veg', budget_inr: reason === 'budget' ? 100 : 300, allergens: ['peanut'] })
    const row = { ...matches[1], restaurant: { ...matches[1].restaurant, is_open: reason !== 'closed' }, dishes: [
      { ...dish, dish_id: 'D0668', ...(reason === 'price' ? { unit_price_inr: 185 } : {}),
        ...(reason === 'diet' ? { veg_type: 'nonveg' as const } : {}),
        ...(reason === 'allergen' ? { allergens: ['peanut' as const] } : {}) },
      ...(reason === 'duplicate' ? [{ ...dish, dish_id: 'D0669' }] : []),
    ] }
    app.catalogue([row])
    const result = await app.turn('Add one Schezwan Fried Rice (Regular) from Sweet House 27 for ₹184 and show the preview.', new Error('Provider unavailable'), undefined, 'live')
    expect(result.kind).toBe('question')
    expect(app.calls.some(c => c.name === 'add_to_cart' || c.name === 'place_order')).toBe(false)
    expect(app.orders).toBe(0)
    expect(app.complete).not.toHaveBeenCalled()
  })
})
