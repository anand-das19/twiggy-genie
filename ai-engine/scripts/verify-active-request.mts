import { loadEnvFile } from 'node:process'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { createServer } from '../../infrastructure/src/server.ts'
import { createDatabase } from '../../backend/src/index.ts'
import type { Intent } from '../src/intent.ts'

// Run from submission/. This script uses local commerce and deterministic extraction.
loadEnvFile('.env')
const url = new URL(process.env.DATABASE_URL!)
assert(['localhost', '127.0.0.1'].includes(url.hostname), 'Use a local database.')
url.pathname = '/twiggy_backend_step5_test'
const database = createDatabase(url.href)
const empty: Intent = { action: 'search', query: null, quantity: null, selected_item: null, diet: null,
  allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null }
let reply: Intent = empty
const service = createServer({ database, mode: 'fixture', production: false, evalEnabled: true,
  model: { async complete() { return { value: reply, usage: { input_tokens: 0, output_tokens: 0 } } } } })
const server = service.app.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
try {
  assert.equal((await fetch(`${base}/readyz`)).status, 200)
  const issue = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city: 'Delhi', diet: 'any', allergens: [] }) })
  assert.equal(issue.status, 201)
  const { token } = await issue.json() as { token: string }
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  let chat: string | undefined
  const turn = async (text: string, intent: Intent) => {
    reply = intent
    const response = await fetch(`${base}/api/chat/turn`, { method: 'POST', headers,
      body: JSON.stringify({ action: 'message', turn_id: randomUUID(), text, ...(chat ? { chat_id: chat } : {}) }) })
    assert.equal(response.status, 200)
    const result = await response.json() as any
    chat = result.chat_id
    assert.equal(result.mode, 'fixture')
    return result
  }
  const persisted = async () => (await database.query('SELECT active_request FROM chats WHERE chat_id=$1', [chat])).rows[0].active_request
  const count = async () => (await database.query('SELECT count(*)::int AS count FROM orders WHERE user_id=(SELECT user_id FROM chats WHERE chat_id=$1)', [chat])).rows[0].count
  const first = await turn('I want one spicy Schezwan Fried Rice under INR 300, no peanuts, and it should arrive within 30 minutes.', {
    ...empty, query: 'Schezwan Fried Rice', quantity: 1, budget_inr: 300, max_eta: 30, allergens: ['peanut'],
  })
  assert.equal(first.kind, 'suggestions')
  const name = 'Schezwan Fried Rice (Regular)'
  const selected: Intent = { ...empty, action: 'add', query: 'Schezwan Fried Rice', restaurant: 'Sweet House 27', quoted_price_inr: 184, quantity: 1, selected_item: 1 }
  const second = await turn(`Add one ${name} from Sweet House 27 priced at ₹184 to my cart and show me the order preview.`, selected)
  assert.equal(second.kind, 'preview')
  assert.equal(second.cart.restaurant_id, 'R027')
  assert.equal(second.cart.total_inr, 184)
  assert.equal(second.cart.items[0].dish_id, 'D0668')
  assert(second.cart.eta_minutes <= 30)
  const third = await turn('2nd one', { ...empty, action: 'add', selected_item: 2 })
  assert.equal(third.kind, 'question')
  const fourth = await turn('i said sweet house 27', { ...empty, query: 'Sweet House 27' })
  assert.equal(fourth.kind, 'suggestions')
  assert(fourth.matches.every((match: any) => match.restaurant.restaurant_id === 'R027'))
  const long = `Add exactly one ${name} from Sweet House 27, priced at INR 184. My maximum budget for this order is INR 300. Delivery must be within 30 minutes. No peanuts. Show the order preview without placing the order. If no dish satisfies all these conditions, do not add anything.`
  for (let index = 0; index < 2; index++) {
    const result = await turn(long, { ...selected, budget_inr: 300, max_eta: 30, allergens: ['peanut'] })
    assert.equal(result.kind, 'preview')
    assert.equal(result.cart.items.length, 1)
    assert.equal(result.cart.items[0].quantity, 1)
  }
  const seventh = await turn('Fried rice', { ...empty, query: 'Fried rice' })
  assert(seventh.matches.every((match: any) => match.restaurant.restaurant_id === 'R027'))
  assert.deepEqual((await persisted()).intent.allergens, ['peanut'])
  assert.equal((await persisted()).intent.budget_inr, 300)
  assert.equal((await persisted()).intent.max_eta, 30)
  assert.equal(await count(), 0)
  const preview = await turn('Show my order preview.', { ...empty, action: 'preview' })
  assert.equal(preview.kind, 'preview')
  const confirmation = { action: 'message', turn_id: randomUUID(), chat_id: chat, text: 'Yes, confirm my order.' }
  const postConfirmation = async () => {
    const response = await fetch(`${base}/api/chat/turn`, { method: 'POST', headers, body: JSON.stringify(confirmation) })
    assert.equal(response.status, 200)
    return response.json() as Promise<any>
  }
  const order = await postConfirmation()
  assert.equal(order.kind, 'order')
  assert.equal(await count(), 1)
  assert.equal(await persisted(), null)
  assert.deepEqual(await postConfirmation(), order)
  assert.equal(await count(), 1)
  await turn('Find fried rice under ₹300, no peanuts.', { ...empty, query: 'fried rice', budget_inr: 300, allergens: ['peanut'] })
  const noodles = await turn('Find vegetarian noodles under ₹300. I no longer want fried rice.', {
    ...empty, query: 'vegetarian noodles', diet: 'veg', budget_inr: 300,
  })
  assert.equal(noodles.kind, 'suggestions')
  assert(noodles.matches.flatMap((match: any) => match.dishes).every((dish: any) => dish.veg_type === 'veg' && dish.unit_price_inr <= 300))
  assert.equal((await persisted()).intent.query, 'noodles')
  assert.deepEqual((await persisted()).intent.allergens, ['peanut'])
  assert.equal(await count(), 1)
  console.log(JSON.stringify({ rehearsalTurns: 7, requestPersisted: true, restaurant: 'R027', total_inr: 184,
    etaLimit: 30, zeroOrdersBeforeApproval: true, ordersAfterApproval: 1, requestCleared: true, duplicateReplay: true, groqRequests: 0 }))
} finally {
  server.close()
  await database.end()
}
