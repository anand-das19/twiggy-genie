import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadEnvFile } from 'node:process'
import request from 'supertest'
import { createAuth } from '../../backend/src/auth.ts'
import { createDatabase } from '../../backend/src/index.ts'
import { createServer } from '../../infrastructure/src/server.ts'
import type { Intent } from '../src/intent.ts'
import type { Payloads } from '../src/ports.ts'

loadEnvFile(new URL('../../.env', import.meta.url))
assert(process.env.DATABASE_URL, 'Set the local DATABASE_URL.')
const url = new URL(process.env.DATABASE_URL)
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use local PostgreSQL only.')
url.pathname = '/twiggy_backend_step5_test'
const database = createDatabase(url.href)
const marker = randomUUID().slice(0, 8)
const names = {
  absent: `Absent Recipe ${marker}`,
  plain: `Test Rice ${marker}`,
  restricted: `Test Eggs ${marker}`,
  unknown: `Test Stew ${marker}`,
}
const origin = 'http://127.0.0.1:8080'
const restaurantId = 'R980'
const openAt = Date.parse('2027-01-01T04:30:00.000Z')
let now = openAt
const clock = () => new Date(now)
const profile = {
  city: 'Delhi', address: `Synthetic Diagnostic Check ${marker}`, lat: 28.6139, lng: 77.209,
  diet: 'any', allergens: [], budget_inr: 5000,
} satisfies Payloads['Profile']
const intent: Intent = {
  action: 'search', query: null, quantity: null, selected_item: null, diet: null,
  allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null,
}
let modelCalls = 0
let reply: Intent
const server = createServer({
  mode: 'fixture', database, clock, production: false, publicOrigin: origin,
  model: { async complete() { modelCalls += 1; return { value: reply, usage: { input_tokens: 0, output_tokens: 0 } } } },
})
const auth = createAuth({ database, clock })
const users: string[] = []
let inserted = false

const cases: {
  label: string
  query: string
  expected: RegExp
  profile?: Partial<Payloads['Profile']>
  intent?: Partial<Intent>
  closed?: boolean
}[] = [
  { label: 'no candidates', query: names.absent, expected: /no catalogue dish matched this search in your city/i },
  { label: 'closure before opening', query: names.plain, expected: /restaurants are closed now/i, closed: true },
  { label: 'budget', query: names.plain, expected: /exceed the budget/i, profile: { budget_inr: 199 } },
  { label: 'ETA', query: names.plain, expected: /exceed the delivery time/i, intent: { max_eta: 19 } },
  { label: 'diet', query: names.restricted, expected: /dietary restrictions/i, profile: { diet: 'veg' } },
  { label: 'allergen', query: names.restricted, expected: /allergen you exclude/i, profile: { allergens: ['peanut'] } },
  { label: 'unknown food safety data', query: names.unknown, expected: /lacks reliable food safety data/i },
  { label: 'overlapping blockers', query: names.restricted,
    expected: /budget limits.*dietary restrictions.*excluded allergens.*more than one reason/i,
    profile: { diet: 'veg', allergens: ['peanut'], budget_inr: 199 } },
]

async function search(query: string, overrides: Partial<Payloads['Profile']> = {}, slots: Partial<Intent> = {}) {
  const { token } = await auth.issueEvalToken({ ...profile, ...overrides })
  const context = await auth.authenticateBearer(token, 'eval', randomUUID())
  assert(context && !('error' in context))
  users.push(context.user_id)
  reply = { ...intent, query, ...slots }
  const priorCalls = modelCalls
  const eta = slots.max_eta == null ? '' : ` within ${slots.max_eta} minutes`
  const response = await request(server.app).post('/api/chat/turn')
    .set('Authorization', `Bearer ${token}`)
    .send({ action: 'message', turn_id: randomUUID(), text: `Find ${query}${eta}.` })
    .expect(200)
  const body = response.body as Payloads['ChatResult']
  assert.equal(modelCalls, priorCalls + 1, 'Use exactly one fixture call for extraction.')
  assert.deepEqual(body.trace.map(entry => [entry.tool, entry.outcome]), [['view_cart', 'ok'], ['search_restaurants', 'ok']])
  assert.equal(body.order, null)
  assert.equal(body.preview, null)
  assert.equal(Object.hasOwn(body, 'diagnostics'), false)
  return body
}

try {
  const client = await database.connect()
  try {
    await client.query('BEGIN')
    await client.query(`INSERT INTO restaurants
      (restaurant_id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band)
      VALUES ($1, $2, 'Delhi', 'Indian', $3, $4, 4, '10:00-23:00', true, 1)`,
    [restaurantId, `Synthetic Diagnostic ${marker}`, profile.lat, profile.lng])
    await client.query(`INSERT INTO dishes
      (dish_id, restaurant_id, name, veg_type, jain_friendly, allergens, unit_price_inr, prep_minutes, spice_level, rating)
      VALUES ('D9800', $1, $2, 'veg', true, '{}', 200, 20, 1, 4),
             ('D9801', $1, $3, 'egg', false, '{peanut}', 200, 20, 1, 4),
             ('D9802', $1, $4, 'veg', true, '{peanut,peanut}', 200, 20, 1, 4)`,
    [restaurantId, names.plain, names.restricted, names.unknown])
    await client.query('COMMIT')
    inserted = true
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  for (const test of cases) {
    now = test.closed ? openAt - 1 : openAt
    const body = await search(test.query, test.profile, test.intent)
    assert.equal(body.kind, 'question', test.label)
    assert.match(body.message, test.expected, test.label)
    assert.deepEqual(body.matches, [], test.label)
    assert(!body.message.includes(marker), 'Do not expose rejected catalogue details.')
    console.log(`PASS ${test.label}`)
  }

  const control = await search(names.plain)
  assert.equal(control.kind, 'suggestions')
  assert.deepEqual(control.matches.flatMap(match => match.dishes.map(dish => dish.dish_id)), ['D9800'])
  const { rows: [counts] } = await database.query(`SELECT
    (SELECT count(*)::int FROM cart_items WHERE user_id = ANY($1::uuid[])) AS lines,
    (SELECT count(*)::int FROM orders WHERE user_id = ANY($1::uuid[])) AS orders`, [users])
  assert.deepEqual(counts, { lines: 0, orders: 0 })
  console.log(`PASS opening-boundary control. ${cases.length + 1} cases, ${modelCalls} fixture extractions, zero live requests.`)
} finally {
  try {
    if (users.length) await database.query('DELETE FROM users WHERE user_id = ANY($1::uuid[])', [users])
  } finally {
    try {
      if (inserted) {
        await database.query('DELETE FROM dishes WHERE restaurant_id = $1', [restaurantId])
        await database.query('DELETE FROM restaurants WHERE restaurant_id = $1', [restaurantId])
      }
    } finally {
      await server.close()
      await database.end()
    }
  }
}
