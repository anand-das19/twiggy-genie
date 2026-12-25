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
import { estimateInputTokens, maxCompletionTokens } from '../src/provider.js'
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
        case 'search_restaurants': output = { matches: options }; break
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
        default: throw new Error('Unexpected tool')
      }
      return structuredClone(output) as ToolPayloads[Name]['output']
    }, async close() {},
  })
  const genie = (mode: 'fixture' | 'live' = 'fixture') => createGenie({ mode, env: {}, model: { complete }, chatStore: store, openToolClient,
    clock: () => now, loadProfile: async () => saved })
  return {
    store, finish, calls, auth, complete,
    get orders() { return orders },
    get active() { return finish.mock.calls.at(-1)?.[3] as ActiveRequest | null },
    advance: (ms: number) => { now += ms },
    catalogue: (value: typeof matches) => { options = value },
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
    expect(seventh.matches.map(m => m.restaurant.name)).toEqual(['Sweet House 27'])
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
    const result = await app.turn('Add it from Sweet House 27.', { ...empty, action: 'add', restaurant: reason === 'restaurant' ? 'Missing restaurant' : 'Sweet House 27', quoted_price_inr: reason === 'price' ? 185 : null }, initial.chat_id)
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
    expect(app.active?.intent).toMatchObject({ query: 'noodles', diet: 'veg', allergens: ['peanut'], budget_inr: 300, max_eta: 30 })
    expect(app.active?.spice_preference).toBeNull()
    expect(app.calls.filter(c => c.name === 'search_restaurants').at(-1)?.input).toMatchObject({
      query: 'noodles', constraints: { diet: 'veg', exclude_allergens: ['peanut'], max_total_inr: 300, max_eta_minutes: 30 },
    })
    expect(app.calls.some(c => c.name === 'add_to_cart')).toBe(false)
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
