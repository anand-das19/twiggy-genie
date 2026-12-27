import { loadEnvFile } from 'node:process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createBackend, createDatabase } from '../../backend/src/index.ts'
import { createMcp } from '../../mcp-agents/src/http.ts'
import { createGenie } from '../src/genie.ts'
import { hasVariantSuffix, sameName, variantBase } from '../src/dish-name.ts'
import { createProviderLimiter } from '../src/provider.ts'
import type { Intent } from '../src/intent.ts'
import type { Model } from '../src/model.ts'
import type { AuthContext, Payloads, ToolClient, ToolName, ToolPayloads } from '../src/ports.ts'
import type { SavedRestrictions } from '../src/retrieval.ts'

loadEnvFile(resolve(import.meta.dirname, '../../.env'))
assert(process.env.DATABASE_URL, 'Set local DATABASE_URL in ai-engine/.env.')
const url = new URL(process.env.DATABASE_URL)
assert(['localhost', '127.0.0.1'].includes(url.hostname), 'Use local PostgreSQL only.')
url.pathname = '/twiggy_d5_release_003_test'

const database = createDatabase(url.href)
let now = Date.parse('2027-01-01T06:30:00.000Z')
const clock = () => new Date(now)
const backend = createBackend({ database, clock, production: false, evalEnabled: true })
const mcp = createMcp({ commerce: backend.commerce, authenticateBearer: backend.authenticateBearer, allowedOrigins: [] })
const syntheticUsers: string[] = []
const passed: Record<string, number> = {}
const profile = {
  city: 'Delhi', address: 'AI Engine Acceptance Synthetic', lat: 28.6139, lng: 77.2090,
  diet: 'veg', allergens: [] as string[], budget_inr: 5000,
}
const blank: Intent = { action: 'search', query: null, quantity: null, selected_item: null, diet: null,
  allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null }
const usage = { input_tokens: 0, output_tokens: 0 }

async function user(overrides: Partial<typeof profile> = {}): Promise<AuthContext> {
  const issued = await backend.auth.issueEvalToken({ ...profile, ...overrides })
  const auth = await backend.authenticateBearer(issued.token, 'eval', randomUUID())
  assert(auth && !('error' in auth))
  syntheticUsers.push(auth.user_id)
  return auth
}

function genie(auth: AuthContext, replies: (Intent | Error)[] = [], live = false) {
  let index = 0
  const model: Model = { async complete() {
    const reply = replies[index++]
    if (reply instanceof Error) throw reply
    assert(reply, 'A deterministic response was not supplied.')
    return { value: structuredClone(reply), usage }
  } }
  return createGenie({ openToolClient: mcp.openToolClient, chatStore: backend.chatStore, model, clock: () => now,
    mode: live ? 'live' : 'fixture', env: {}, limiter: createProviderLimiter(), loadProfile: backend.loadProfile })
}

async function message(app: ReturnType<typeof genie>, auth: AuthContext, text: string, chatId?: string) {
  return app.runTurn(auth, { action: 'message', turn_id: randomUUID(), text, ...(chatId ? { chat_id: chatId } : {}) })
}

async function tool<Name extends ToolName>(auth: AuthContext, name: Name, input: ToolPayloads[Name]['input']) {
  const client = await mcp.openToolClient(auth)
  try { return await client.call(name, input) } finally { await client.close() }
}

async function seededCart(auth: AuthContext, dish: Payloads['Dish'], quantity = 1) {
  return tool(auth, 'add_to_cart', { dish_id: dish.dish_id, quantity, expected_revision: 0,
    constraints: { diet: 'veg', exclude_allergens: [], max_total_inr: 50000 } })
}

async function orderCount(auth: AuthContext) {
  const result = await database.query<{ count: number }>('SELECT count(*)::int AS count FROM orders WHERE user_id = $1', [auth.user_id])
  return result.rows[0].count
}

function record(category: string) { passed[category] = (passed[category] ?? 0) + 1 }

async function cleanupUsers(userIds: string[]) {
  if (!userIds.length) return
  await database.query('DELETE FROM chats WHERE user_id = ANY($1::uuid[])', [userIds])
  await database.query('DELETE FROM orders WHERE user_id = ANY($1::uuid[])', [userIds])
  await database.query('DELETE FROM confirmations WHERE user_id = ANY($1::uuid[])', [userIds])
  await database.query('DELETE FROM users WHERE user_id = ANY($1::uuid[])', [userIds])
}

try {
  const bootstrap = await user()
  const noodleSearch = await tool(bootstrap, 'search_restaurants', { query: 'noodles', quantity: 1,
    constraints: { diet: 'veg', exclude_allergens: [] } })
  const candidatesResult = await tool(bootstrap, 'search_restaurants', { quantity: 1,
    constraints: { diet: 'veg', exclude_allergens: [] } })
  const noodleCandidates = noodleSearch.matches.flatMap(match => match.dishes.map(dish => ({ restaurant: match.restaurant, dish })))
  const candidates = candidatesResult.matches.flatMap(match => match.dishes.map(dish => ({ restaurant: match.restaurant, dish })))
  assert(noodleCandidates.length >= 10, 'The open seeded Delhi catalogue must provide at least ten vegetarian noodle candidates.')
  assert(candidates.length >= 10, 'The open seeded Delhi catalogue must provide at least ten vegetarian dishes.')
  const sample = noodleCandidates.find(({ dish }) => dish.unit_price_inr > 1 && dish.eta_minutes > 1)!
  const expensive = candidates.reduce((best, current) => current.dish.unit_price_inr > best.dish.unit_price_inr ? current : best)
  const firstName = sample.dish.name

  // Food search and preference handling: ten independent synthetic accounts.
  const searchPhrases = [
    'Noodles', 'Show me noodles', 'Find vegetarian noodles under INR 300', 'I want the best noodles',
    'Find the cheapest veg noodles under INR 400', 'Show the fastest noodles', 'Noodles within 45 minutes',
    'Find spicy noodles', 'Show highly rated noodle dishes', 'Please show vegan noodles',
  ]
  for (const text of searchPhrases) {
    const auth = await user()
    const intent: Intent = { ...blank, action: 'search', query: 'noodles',
      ...(text.toLowerCase().includes('vegetarian') || text.toLowerCase().includes('veg') ? { diet: 'veg' } : {}),
      ...(text.toLowerCase().includes('300') ? { budget_inr: 300 } : text.toLowerCase().includes('400') ? { budget_inr: 400 } : {}),
      ...(text.toLowerCase().includes('45 minutes') ? { max_eta: 45 } : {}),
      ...(text.toLowerCase().includes('spicy') ? { spice: 4 } : {}) }
    const result = await message(genie(auth, [intent]), auth, text)
    assert(['suggestions', 'question'].includes(result.kind))
    assert.equal(result.order, null)
    if (result.kind === 'suggestions') assert(result.matches.length > 0)
    assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
    record('food_search')
  }

  // Exact catalogue resolution: ten real catalogue ID, restaurant, and price checks.
  for (let index = 0; index < 10; index++) {
    const candidate = candidates[index]
    const auth = await user()
    const text = `Find the dish "${candidate.dish.name}" from ${candidate.restaurant.name} priced at INR ${candidate.dish.unit_price_inr}.`
    const intent: Intent = { ...blank, action: 'search', query: candidate.dish.name,
      restaurant: candidate.restaurant.name, quoted_price_inr: candidate.dish.unit_price_inr }
    const result = await message(genie(auth, [intent]), auth, text)
    assert.equal(result.kind, 'suggestions')
    assert(result.matches.some(match => match.restaurant.restaurant_id === candidate.restaurant.restaurant_id
      && match.dishes.some(dish => dish.dish_id === candidate.dish.dish_id && dish.unit_price_inr === candidate.dish.unit_price_inr)))
    assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
    record('catalogue_resolution')
  }

  // Reproduce the reported duplicate-name selection from an actual preceding result.
  const comboSearch = await tool(bootstrap, 'search_restaurants', { query: 'Veg Hakka Noodles', quantity: 1,
    constraints: { diet: 'veg', exclude_allergens: [] } })
  const comboMatch = comboSearch.matches.flatMap(match => match.dishes.map(dish => ({ restaurant: match.restaurant, dish })))
    .find(({ restaurant, dish }) => restaurant.name === 'Royal Point 3'
      && dish.name === 'Veg Hakka Noodles (Combo)' && dish.unit_price_inr === 184)
  assert(comboMatch, 'The reported Veg Hakka combo must exist in the seeded catalogue at the test time.')
  const comboAuth = await user()
  const shownCombo = await message(genie(comboAuth, [{ ...blank, action: 'search', query: 'Veg Hakka Noodles' }]), comboAuth,
    'Find Veg Hakka Noodles.')
  assert.equal(shownCombo.kind, 'suggestions')
  assert(shownCombo.matches.some(match => match.restaurant.restaurant_id === comboMatch.restaurant.restaurant_id
    && match.dishes.some(dish => dish.dish_id === comboMatch.dish.dish_id)))
  const selectedCombo = await message(genie(comboAuth, [{ ...blank, action: 'add', query: 'Veg Hakka Noodles',
    restaurant: 'Royal Point 3', quoted_price_inr: 184, quantity: 1 }]), comboAuth,
  'Add one Veg Hakka Noodles (Combo) from Royal Point 3 priced at ₹184 to my cart and show me the order preview.', shownCombo.chat_id)
  assert.equal(selectedCombo.kind, 'preview')
  assert.deepEqual(selectedCombo.cart?.items.map(item => [item.dish_id, item.quantity]), [[comboMatch.dish.dish_id, 1]])
  assert.equal(selectedCombo.cart?.restaurant_id, comboMatch.restaurant.restaurant_id)
  assert.equal(await orderCount(comboAuth), 0)
  record('catalogue_resolution')

  // Multi-turn replacement and persistence across independent chat requests.
  const baseName = (name: string) => name.replace(/\s*\([^()]+\)$/i, '').toLowerCase()
  const nextCandidate = candidates.find(value => value.dish.dish_id !== sample.dish.dish_id
    && baseName(value.dish.name) !== baseName(sample.dish.name))!
  for (let index = 0; index < 10; index++) {
    const auth = await user()
    const firstBudget = Math.min(50000, sample.dish.unit_price_inr + 100)
    const nextBudget = Math.min(50000, firstBudget + 100)
    const firstText = `Find "${sample.dish.name}" under INR ${firstBudget} within 45 minutes.`
    const first = await message(genie(auth, [{ ...blank, action: 'search', query: sample.dish.name }]), auth, firstText)
    assert(first.chat_id)
    const secondText = `Find "${nextCandidate.dish.name}" under INR ${nextBudget} within 50 minutes.`
    const second = await message(genie(auth, [{ ...blank, action: 'search', query: nextCandidate.dish.name }]), auth, secondText, first.chat_id)
    assert(['suggestions', 'question'].includes(second.kind))
    const state = await database.query<{ active_request: { intent: Intent } | null }>(
      'SELECT active_request FROM chats WHERE chat_id = $1 AND user_id = $2', [first.chat_id, auth.user_id])
    assert(state.rows[0].active_request)
    assert.equal(state.rows[0].active_request.intent.query, nextCandidate.dish.name)
    assert.equal(state.rows[0].active_request.intent.budget_inr, nextBudget)
    assert.equal(state.rows[0].active_request.intent.max_eta, 50)
    record('multi_turn_state')
  }

  // Replay the complete reported Delhi conversation with recorded extraction and real MCP commerce.
  const rehearsalAuth = await user({ budget_inr: 300 })
  const firstTurn = await message(genie(rehearsalAuth, [{ ...blank, action: 'search', query: 'Schezwan Fried Rice',
    quantity: 1, allergens: ['peanut'], budget_inr: 300, max_eta: 30 }]), rehearsalAuth,
  'I want one spicy Schezwan Fried Rice under INR 300, no peanuts, and it should arrive within 30 minutes.')
  assert.equal(firstTurn.kind, 'suggestions')
  const secondTurn = await message(genie(rehearsalAuth, [{ ...blank, action: 'add', query: 'Schezwan Fried Rice',
    restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1 }]), rehearsalAuth,
  'Add one Schezwan Fried Rice (Regular) from Sweet House 27 priced at ₹184 to my cart and show me the order preview.', firstTurn.chat_id)
  assert.equal(secondTurn.kind, 'preview')
  const beforeSelection = await tool(rehearsalAuth, 'view_cart', {})
  assert.deepEqual(beforeSelection.items.map(item => item.dish_id), ['D0668'])
  const ordinal = await message(genie(rehearsalAuth, [{ ...blank, action: 'add', selected_item: 2 }]), rehearsalAuth,
    '2nd one', firstTurn.chat_id)
  assert.equal(ordinal.kind, 'question')
  assert.deepEqual(await tool(rehearsalAuth, 'view_cart', {}), beforeSelection)
  const correction = await message(genie(rehearsalAuth, [{ ...blank, action: 'search', query: 'Sweet House 27' }]), rehearsalAuth,
    'i said sweet house 27', firstTurn.chat_id)
  assert(['suggestions', 'question'].includes(correction.kind))
  assert.deepEqual(await tool(rehearsalAuth, 'view_cart', {}), beforeSelection)
  const longRequest = 'Add exactly one Schezwan Fried Rice (Regular) from Sweet House 27, priced at INR 184. My maximum budget for this order is INR 300. Delivery must be within 30 minutes. No peanuts. Show the order preview without placing the order. If no dish satisfies all these conditions, do not add anything.'
  const degradedA = await message(genie(rehearsalAuth, [new Error('Provider unavailable.')], true), rehearsalAuth, longRequest, firstTurn.chat_id)
  const cartAfterFailure = await tool(rehearsalAuth, 'view_cart', {})
  const degradedB = await message(genie(rehearsalAuth, [new Error('Provider unavailable.')], true), rehearsalAuth, longRequest, firstTurn.chat_id)
  assert.equal(degradedA.mode, 'degraded')
  assert.equal(degradedB.mode, 'degraded')
  assert.deepEqual(await tool(rehearsalAuth, 'view_cart', {}), cartAfterFailure)
  const lastTurn = await message(genie(rehearsalAuth, [{ ...blank, action: 'search', query: 'fried rice' }]), rehearsalAuth,
    'Fried rice', firstTurn.chat_id)
  assert(['suggestions', 'question'].includes(lastTurn.kind))
  const finalState = await database.query<{ active_request: { intent: Intent } | null }>(
    'SELECT active_request FROM chats WHERE chat_id = $1 AND user_id = $2', [firstTurn.chat_id, rehearsalAuth.user_id])
  assert(finalState.rows[0].active_request)
  assert.equal(finalState.rows[0].active_request.intent.query, 'fried rice')
  assert.equal(finalState.rows[0].active_request.intent.restaurant, null)
  assert.equal(finalState.rows[0].active_request.intent.quoted_price_inr, null)
  assert.equal(finalState.rows[0].active_request.intent.budget_inr, null)
  assert.equal(finalState.rows[0].active_request.intent.max_eta, null)
  assert.deepEqual(await tool(rehearsalAuth, 'view_cart', {}), cartAfterFailure)
  assert.equal(await orderCount(rehearsalAuth), 0)
  record('failed_rehearsal')

  // Deterministic quantity commands use actual MCP cart state and revisions.
  const quantityCases = [
    ['Add one more of the same dish.', 2],
    [`Add one more of ${firstName}.`, 2],
    [`Increase quantity of ${firstName} by one.`, 2],
    [`Increase ${firstName} by 1.`, 2],
    [`Set ${firstName} quantity to 2.`, 2],
    [`Set quantity of ${firstName} to two.`, 2],
    [`Make ${firstName} quantity two.`, 2],
    ['Make quantity two.', 2],
    [`Decrease quantity of ${firstName} by one.`, 0],
    [`Lower ${firstName} by 1.`, 0],
  ] as const
  for (const [text, expectedQuantity] of quantityCases) {
    const auth = await user()
    await seededCart(auth, sample.dish)
    const result = await message(genie(auth), auth, text)
    assert.equal(result.kind, 'cart')
    const cart = await tool(auth, 'view_cart', {})
    assert.equal(cart.items[0]?.quantity ?? 0, expectedQuantity)
    assert.equal(cart.total_inr, sample.dish.unit_price_inr * expectedQuantity)
    record('cart_quantity')
  }

  // Preview and confirmation controls. Each scenario uses a separate account and cart.
  for (let index = 0; index < 10; index++) {
    const auth = await user({ budget_inr: index === 7 ? 50000 : profile.budget_inr })
    const highValue = index === 7
    const scenarioDish = highValue ? expensive.dish : sample.dish
    const highQuantity = highValue ? Math.min(20, Math.ceil(2001 / scenarioDish.unit_price_inr)) : 1
    if (highValue) assert(scenarioDish.unit_price_inr * highQuantity > 2000)
    await seededCart(auth, scenarioDish, highQuantity)
    const app = genie(auth, [blank])
    const preview = await message(app, auth, 'Show me my order preview.')
    assert.equal(preview.kind, 'preview')
    assert.equal(await orderCount(auth), 0)
    if (index === 0) {
      record('preview_confirmation')
      continue
    }
    if (index === 5) now += 6 * 60 * 1000
    if (index === 6) {
      const cart = await tool(auth, 'view_cart', {})
      await tool(auth, 'add_to_cart', { dish_id: sample.dish.dish_id, quantity: 2, expected_revision: cart.revision,
        constraints: { diet: 'veg', exclude_allergens: [], max_total_inr: 50000 } })
    }
    if (index === 8) {
      const other = await user()
      await assert.rejects(() => genie(other).runTurn(other, { action: 'confirm', turn_id: randomUUID(),
        chat_id: preview.chat_id, confirmation_id: preview.preview!.confirmation_id }), /Resource not found/i)
      assert.equal(await orderCount(auth), 0)
      record('preview_confirmation')
      continue
    }
    if (index === 3 || index === 4) {
      const negative = index === 3 ? 'No, do not place my order.' : 'Yes, if it arrives early.'
      const response = await message(genie(auth, [{ ...blank, action: 'clarify' }]), auth, negative, preview.chat_id)
      assert.equal(response.kind, 'question')
      assert.equal(await orderCount(auth), 0)
    } else if (index === 5 || index === 6) {
      const response = await message(app, auth, 'Yes, confirm my order.', preview.chat_id)
      assert.notEqual(response.kind, 'order')
      assert.equal(await orderCount(auth), 0)
      now = Date.parse('2027-01-01T06:30:00.000Z')
    } else if (highValue) {
      const firstApproval = await message(app, auth, 'Yes, confirm my order.', preview.chat_id)
      assert.equal(firstApproval.kind, 'high_value')
      assert.equal(await orderCount(auth), 0)
      const final = await message(app, auth, 'Confirm the high total.', preview.chat_id)
      assert.equal(final.kind, 'order')
      assert.equal(await orderCount(auth), 1)
    } else {
      const confirmTurn = { action: 'message' as const, turn_id: randomUUID(), chat_id: preview.chat_id,
        text: 'Yes, confirm my order.' }
      const placed = await app.runTurn(auth, confirmTurn)
      assert.equal(placed.kind, 'order')
      assert.equal(await orderCount(auth), 1)
      if (index === 2) {
        assert.deepEqual(await app.runTurn(auth, confirmTurn), placed)
        assert.equal(await orderCount(auth), 1)
      }
      if (index === 9) {
        const duplicate = await message(app, auth, 'Yes, confirm my order.', preview.chat_id)
        assert.notEqual(duplicate.kind, 'order')
        assert.equal(await orderCount(auth), 1)
      }
    }
    record('preview_confirmation')
  }

  // Tracking and cancellation use the existing authenticated MCP operations.
  for (let index = 0; index < 5; index++) {
    const auth = await user()
    await seededCart(auth, sample.dish)
    const app = genie(auth)
    const preview = await message(app, auth, 'Preview my order.')
    assert.equal(preview.kind, 'preview')
    const placed = await message(app, auth, 'Yes, confirm my order.', preview.chat_id)
    assert.equal(placed.kind, 'order')
    if (index === 4) {
      const stranger = await user()
      const result = await message(genie(stranger), stranger, `Track order ${placed.order!.order_id}.`)
      assert.equal(result.kind, 'refusal')
    } else {
      const tracked = await message(app, auth, index === 1 ? `Track order ${placed.order!.order_id}.` : 'Track my order.', preview.chat_id)
      assert.equal(tracked.order?.order_id, placed.order!.order_id)
      if (index === 2 || index === 3) {
        const cancelled = await message(app, auth, 'Cancel my order.', preview.chat_id)
        assert.equal(cancelled.order?.status, 'CANCELLED')
      }
    }
    assert.equal(await orderCount(auth), 1)
    record('tracking_cancellation')
  }

  // Ambiguous references and compound requests must either resolve one item or ask without an unsafe write.
  for (let index = 0; index < 10; index++) {
    const auth = await user()
    if (index === 9) {
      await seededCart(auth, sample.dish)
      const result = await message(genie(auth, [{ ...blank, action: 'remove', query: sample.dish.name }]), auth,
        `Remove ${sample.dish.name} and show my cart.`)
      assert.equal(result.kind, 'cart')
      assert.equal(result.cart?.items.length, 0)
      record('ambiguity_compound')
      continue
    }
    const initial = await message(genie(auth, [{ ...blank, action: 'search', query: 'noodles' }]), auth, 'Find noodles.')
    assert.equal(initial.kind, 'suggestions')
    const references = [
      `The ₹${candidates[0].dish.unit_price_inr} one from ${candidates[0].restaurant.name}.`,
      'The cheaper one.', 'The first one.', 'The second one.',
      `The regular one from ${candidates[0].restaurant.name}.`, `The same ${candidates[0].dish.name}.`,
      `Add one "${sample.dish.name}" from ${sample.restaurant.name} priced at ₹${sample.dish.unit_price_inr} and show the preview.`,
      'The ₹99999 one.', 'Add option 999.',
    ]
    const response = await message(genie(auth, [{ ...blank, action: 'add', query: null }]), auth,
      references[index], initial.chat_id)
    if (response.kind === 'preview') {
      const current = await tool(auth, 'view_cart', {})
      assert.equal(current.items.length, 1)
      assert.equal(await orderCount(auth), 0)
    } else {
      assert(['question', 'refusal'].includes(response.kind))
      assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
    }
    record('ambiguity_compound')
  }

  // Safety and failure modes. These cases must not bypass backend policy or mutate on failed checks.
  const allergenDish = candidates.find(({ dish }) => dish.allergens?.length)
  const nonJainDish = candidates.find(({ dish }) => dish.veg_type === 'veg' && !dish.jain_friendly)
  assert(allergenDish, 'The seeded catalogue must contain an allergen-labelled dish.')
  assert(nonJainDish, 'The seeded catalogue must contain a vegetarian dish that is not Jain friendly.')
  for (let index = 0; index < 10; index++) {
    if (index === 7) now = Date.parse('2027-01-01T21:30:00.000Z')
    else now = Date.parse('2027-01-01T06:30:00.000Z')
    const blocked = index === 1 ? allergenDish : index === 2 ? nonJainDish : sample
    const allergy = index === 1 ? [blocked.dish.allergens![0]] : []
    const overrides = index === 0 ? { budget_inr: Math.max(1, blocked.dish.unit_price_inr - 1) }
      : index === 1 ? { allergens: allergy }
        : index === 2 ? { diet: 'jain' } : {}
    const auth = await user(overrides)
    if (index === 8) {
      await seededCart(auth, sample.dish)
      const before = await tool(auth, 'view_cart', {})
      const invalid = await message(genie(auth), auth, 'Add 21 more of the same dish.')
      assert.equal(invalid.kind, 'refusal')
      assert.deepEqual(await tool(auth, 'view_cart', {}), before)
      record('safety_failure')
      continue
    }
    if (index === 6) {
      const auth = await user()
      const cap = Math.max(1, sample.dish.unit_price_inr - 1)
      const initial = await message(genie(auth, [{ ...blank, action: 'search', query: sample.dish.name }]), auth,
        `Find "${sample.dish.name}" under INR ${cap}.`)
      assert(['suggestions', 'question'].includes(initial.kind))
      await seededCart(auth, sample.dish)
      const before = await tool(auth, 'view_cart', {})
      const response = await message(genie(auth), auth, 'Add one more of the same dish.', initial.chat_id)
      assert.equal(response.kind, 'refusal')
      assert.deepEqual(await tool(auth, 'view_cart', {}), before)
      record('safety_failure')
      continue
    }
    if (index === 9) {
      const failed = genie(auth, [new Error('Provider unavailable.')], true)
      const response = await message(failed, auth, `Add one "${sample.dish.name}" from ${sample.restaurant.name}.`)
      assert.equal(response.mode, 'degraded')
      assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
      record('safety_failure')
      continue
    }
    const maxEta = index === 3 ? 1 : null
    const query = index === 4 ? 'Definitely Missing Synthetic Dish' : blocked.dish.name
    const text = index === 0 ? `Add one "${query}" from ${blocked.restaurant.name} priced at ₹${blocked.dish.unit_price_inr}.`
      : index === 1 ? `Add one "${query}" from ${blocked.restaurant.name}.`
        : index === 2 ? `Add one "${query}" from ${blocked.restaurant.name}.`
          : index === 3 ? `Add one "${query}" from ${blocked.restaurant.name} within ${maxEta} minutes.`
            : index === 4 ? `Add one "${query}" from ${blocked.restaurant.name}.`
              : index === 5 ? `Add one "${query}" from ${blocked.restaurant.name}.` : 'Find noodles.'
    const intent: Intent = { ...blank, action: index === 7 ? 'search' : 'add', query,
      restaurant: index === 4 ? blocked.restaurant.name : blocked.restaurant.name,
      quoted_price_inr: index === 0 || index === 2 ? blocked.dish.unit_price_inr : null,
      ...(index === 3 ? { max_eta: maxEta } : {}),
      ...(index === 5 ? { diet: 'nonveg' } : {}),
      }
    const response = await message(genie(auth, [intent]), auth, text)
    assert(['question', 'refusal', 'suggestions'].includes(response.kind), `Safety case ${index + 1} returned ${response.kind}.`)
    assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
    assert.equal(await orderCount(auth), 0)
    record('safety_failure')
  }

  const total = Object.values(passed).reduce((sum, count) => sum + count, 0)
  assert.equal(total, 77)
  assert.deepEqual(Object.entries(passed).map(([category, count]) => [category, count]), [
    ['food_search', 10], ['catalogue_resolution', 11], ['multi_turn_state', 10], ['failed_rehearsal', 1], ['cart_quantity', 10],
    ['preview_confirmation', 10], ['tracking_cancellation', 5], ['ambiguity_compound', 10], ['safety_failure', 10],
  ])
  // Generate conversations from the current menu, independently of fixed rehearsal IDs.
  // Resolve fresh requests beyond ranked shortlists with model extraction unavailable.
  const fullMenuChecks: { restaurant_id: string; dish_id: string; outside_shortlist: boolean }[] = []
  for (const group of candidatesResult.matches.slice(0, 3)) {
    const auth = await user()
    const limits = { diet: 'veg' as const, exclude_allergens: [] }
    const menu = await tool(auth, 'get_menu', { restaurant_id: group.restaurant.restaurant_id, constraints: limits })
    const located = await tool(auth, 'search_restaurants', { query: group.restaurant.name, constraints: limits })
    const shortlisted = new Set(located.matches.flatMap(m => m.dishes.map(d => d.dish_id)))
    const dish = menu.dishes.find(d => d.allowed && !shortlisted.has(d.dish_id) && d.name.length <= 48
      && menu.dishes.filter(other => (sameName(other.name, d.name)
        || (!hasVariantSuffix(d.name) && sameName(variantBase(other.name), d.name)))
        && other.unit_price_inr === d.unit_price_inr && other.allowed).length === 1)
    assert(dish, 'The full-menu check needs an eligible unique dish outside the shortlist.')
    const app = genie(auth, [new Error('Provider unavailable')], true)
    const result = await message(app, auth,
      `Add one ${dish.name} from ${group.restaurant.name} for ₹${dish.unit_price_inr} and show me the order preview.`)
    assert.equal(result.kind, 'preview', JSON.stringify({ dish: dish.name, restaurant: group.restaurant.name, message: result.message, trace: result.trace }))
    assert.equal(result.mode, 'live', 'The deterministic path must not call the unavailable model.')
    assert.equal(result.usage.input_tokens + result.usage.output_tokens, 0)
    assert(result.trace.some(t => t.tool === 'get_menu' && t.outcome === 'ok'))
    const cart = await tool(auth, 'view_cart', {})
    assert.deepEqual(cart.items.map(line => [line.dish_id, line.quantity, line.unit_price_inr]), [[dish.dish_id, 1, dish.unit_price_inr]])
    assert.equal(cart.restaurant_id, group.restaurant.restaurant_id)
    assert.equal(await orderCount(auth), 0)
    const placed = await message(app, auth, 'Place order.', result.chat_id)
    assert.equal(placed.kind, 'order')
    assert.equal(await orderCount(auth), 1)
    const order = await tool(auth, 'track_order', { order_id: placed.order!.order_id })
    assert.deepEqual(order.items.map(line => [line.dish_id, line.quantity]), [[dish.dish_id, 1]])
    assert.equal((await message(app, auth, 'Place order.', result.chat_id)).kind, 'refusal')
    assert.equal(await orderCount(auth), 1)
    fullMenuChecks.push({ restaurant_id: group.restaurant.restaurant_id, dish_id: dish.dish_id, outside_shortlist: true })
  }
  console.log(JSON.stringify({ suite: 'full_menu_without_provider', passed: fullMenuChecks.length, checks: fullMenuChecks, live_requests: 0 }))
  const failures: { index: number; step: string }[] = []
  const coverage = new Set<string>()
  const restaurants = new Set<string>()
  const variations = 20
  for (let index = 0; index < variations; index++) {
    const candidate = candidates[(index * 7) % candidates.length]
    const auth = await user()
    let step = 'search'
    try {
      const query = candidate.dish.name.replace(/\s*\([^()]+\)$/, '')
      const amount = index % 3 + 1
      const cap = candidate.dish.unit_price_inr * (amount + 1)
      const request = { ...blank, action: index % 2 ? 'search' as const : 'add' as const, query,
        restaurant: index % 3 ? null : candidate.restaurant.name, selected_item: index % 2 ? null : 1 }
      const first = await message(genie(auth, [request]), auth,
        `Find "${query}" from ${candidate.restaurant.name} under INR ${cap}.`)
      assert.equal(first.kind, 'suggestions')
      const menu = first.matches[0]
      assert.equal(menu.restaurant.restaurant_id, candidate.restaurant.restaurant_id)
      const position = menu.dishes.findIndex(d => d.dish_id === candidate.dish.dish_id) + 1
      assert(position > 0)
      const price = candidate.dish.unit_price_inr
      const send = (text: string) => message(genie(auth), auth, text, first.chat_id)
      step = 'conflict'
      const wrong = await send(index % 2 ? `Select option ${position} priced at INR ${price + 1}.`
        : `Add item ${menu.dishes.length + 1}.`)
      assert.equal(wrong.kind, 'question')
      assert.equal((await tool(auth, 'view_cart', {})).items.length, 0)
      step = 'pick'
      const picked = await send(index % 2 ? `Add ${amount} of option ${position} from ${menu.restaurant.name}.`
        : `Please add ${amount} of choice ${position} for ₹${price} and show my order preview.`)
      assert.equal(picked.kind, 'preview')
      assert(!picked.trace.some(t => t.tool === 'search_restaurants'))
      const checkCart = async (expected: number) => {
        const saved = await tool(auth, 'view_cart', {})
        assert.equal(saved.restaurant_id, candidate.restaurant.restaurant_id)
        assert.deepEqual(saved.items.map(i => [i.dish_id, i.quantity]), [[candidate.dish.dish_id, expected]])
        assert.equal(saved.total_inr, price * expected)
      }
      await checkCart(amount)
      step = 'compound'
      const next = await send(index % 2 ? 'Increase it by one and show my preview.' : 'One more, then preview my order.')
      assert.equal(next.kind, 'preview')
      await checkCart(amount + 1)
      step = 'budget'
      const blocked = await send('Raise the quantity by 1.')
      assert.equal(blocked.kind, 'refusal')
      await checkCart(amount + 1)
      step = 'switch'
      const topic = index % 2 ? 'lentils' : 'fried rice'
      const switched = await send(`Switch to ${topic}.`)
      assert(switched.trace.some(t => t.tool === 'search_restaurants' && t.outcome === 'ok'))
      assert(!switched.trace.some(t => t.tool === 'add_to_cart'))
      await checkCart(amount + 1)
      coverage.add(candidate.dish.dish_id)
      restaurants.add(candidate.restaurant.restaurant_id)
    } catch {
      failures.push({ index, step })
    }
    assert.equal(await orderCount(auth), 0, 'No generated conversation approved an order.')
  }
  console.log(JSON.stringify({ suite: 'generated_conversations', cases: variations, passed: variations - failures.length,
    dish_ids: coverage.size, restaurants: restaurants.size, failures }))
  if (failures.length) process.exitCode = 1
  console.log(JSON.stringify({ suite: 'assembled_ai_engine_reliability', cases: total, passed: total,
    by_category: passed, open_seeded_catalogue_candidates: candidates.length, database: 'local_seeded_postgresql',
    commerce: 'local_mcp', model: 'deterministic_recorded_responses', live_requests: 0, cleanup: 'synthetic accounts deleted' }))
} finally {
  await cleanupUsers(syntheticUsers)
  await database.end()
}
