import { Ajv2020 } from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { intentSchema } from './intent.js'
import type { Intent } from './intent.js'
import type { Payloads } from './ports.js'
import { sameName, variantBase } from './dish-name.js'
import { positiveSearchText } from './search-intent.js'

export interface ActiveRequest {
  version: 1
  intent: Intent & { restaurant: string | null; quoted_price_inr: number | null }
  spice_preference: 'spicy' | 'mild' | null
  options: { restaurant_id: string; dish_id: string; unit_price_inr: number; eta_minutes: number }[]
  selection_expires_at: string | null
}

export const activeRequestSchema = {
  type: 'object', additionalProperties: false,
  required: ['version', 'intent', 'spice_preference', 'options', 'selection_expires_at'],
  properties: {
    version: { const: 1 },
    intent: { ...intentSchema, required: Object.keys(intentSchema.properties) },
    spice_preference: { enum: [null, 'spicy', 'mild'] },
    options: { type: 'array', maxItems: 50, items: {
      type: 'object', additionalProperties: false,
      required: ['restaurant_id', 'dish_id', 'unit_price_inr', 'eta_minutes'],
      properties: {
        restaurant_id: { type: 'string', pattern: '^R[0-9]{3}$' },
        dish_id: { type: 'string', pattern: '^D[0-9]{4}$' },
        unit_price_inr: { type: 'integer', minimum: 1, maximum: 50000 },
        eta_minutes: { type: 'integer', minimum: 1, maximum: 300 },
      },
    } },
    selection_expires_at: { anyOf: [{ type: 'null' }, { type: 'string', format: 'date-time' }] },
  },
}
const ajv = new Ajv2020({ ownProperties: true })
formats.default(ajv)
const validate = ajv.compile<ActiveRequest>(activeRequestSchema)

export function readActiveRequest(value: unknown): ActiveRequest | null {
  return validate(value) && Buffer.byteLength(JSON.stringify(value)) <= 16384 ? structuredClone(value) : null
}

const ranks: Record<Payloads['Diet'], number> = { any: 0, nonveg: 0, egg: 1, eggetarian: 1, veg: 2, jain: 3 }
const minimum = (first: number | null, next: number | null) => first === null ? next : next === null ? first : Math.min(first, next)

export function mergeRequest(parsed: Intent, previous: ActiveRequest | null, text: string): ActiveRequest {
  const corrected = /\b(i said|instead|correction|change)\b/i.test(text)
    || (parsed.restaurant != null && parsed.query?.toLowerCase() === parsed.restaurant.toLowerCase())
  const newDish = parsed.query !== null && previous?.intent.query !== null && previous?.intent.query !== undefined
    && !sameName(variantBase(parsed.query), variantBase(previous.intent.query))
    && !parsed.query.toLowerCase().includes(previous.intent.query.toLowerCase())
    && !previous.intent.query.toLowerCase().includes(parsed.query.toLowerCase()) && !corrected && parsed.action !== 'swap'
  const explicitReset = /\b(start over|new request|new order|forget that)\b/i.test(text)
  const reset = explicitReset || newDish
  const prior = reset ? null : previous
  const old = prior?.intent
  const safety = newDish && parsed.action === 'search' && !explicitReset ? previous?.intent : old
  const diet = safety?.diet && parsed.diet && ranks[safety.diet] > ranks[parsed.diet] ? safety.diet : parsed.diet ?? safety?.diet ?? null
  const allergens = [...new Set([...(safety?.allergens ?? []), ...(parsed.allergens ?? [])])]
  const restaurantCorrection = /^\s*(?:i said|instead use|change (?:it )?to)\s+(.+?)[.!]?$/i.exec(text)
  const shorterName = old?.query && parsed.query && old.query.toLowerCase().includes(parsed.query.toLowerCase())
  const intent = {
    ...parsed,
    query: old && ((corrected && (restaurantCorrection || parsed.query?.toLowerCase() === parsed.restaurant?.toLowerCase())) || shorterName) ? old.query : parsed.query ?? old?.query ?? null,
    restaurant: parsed.restaurant ?? restaurantCorrection?.[1] ?? old?.restaurant ?? null,
    quoted_price_inr: parsed.quoted_price_inr ?? old?.quoted_price_inr ?? null,
    quantity: parsed.quantity ?? old?.quantity ?? null,
    diet, allergens: allergens.length ? allergens : parsed.allergens ?? old?.allergens ?? null,
    budget_inr: minimum(safety?.budget_inr ?? null, parsed.budget_inr),
    max_eta: minimum(safety?.max_eta ?? null, parsed.max_eta),
    spice: parsed.spice ?? old?.spice ?? null,
    min_rating: parsed.min_rating ?? old?.min_rating ?? null,
    selected_item: parsed.selected_item,
  }
  return {
    version: 1, intent,
    spice_preference: /\b(spicy|hot)\b/i.test(positiveSearchText(text)) ? 'spicy' : /\bmild\b/i.test(positiveSearchText(text)) ? 'mild' : prior?.spice_preference ?? null,
    options: prior?.options ?? [], selection_expires_at: prior?.selection_expires_at ?? null,
  }
}

export function displayOptions(request: ActiveRequest, matches: Payloads['SearchResult']['matches'], now: number) {
  request.options = matches.flatMap(({ restaurant, dishes }) => dishes.map(dish => ({
    restaurant_id: restaurant.restaurant_id, dish_id: dish.dish_id,
    unit_price_inr: dish.unit_price_inr, eta_minutes: dish.eta_minutes,
  })))
  request.selection_expires_at = request.options.length ? new Date(now + 300000).toISOString() : null
}
