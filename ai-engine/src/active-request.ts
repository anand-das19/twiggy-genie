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

export function restaurantCorrection(text: string) {
  return /^\s*(?:i said|i meant|instead use|change (?:it )?to)\s+(?:from\s+)?(.+?)[.!]?\s*$/i.exec(text)?.[1]
}

export function mergeRequest(parsed: Intent, previous: ActiveRequest | null, text: string): ActiveRequest {
  const explicitReset = /\b(start over|new request|new order|forget that)\b/i.test(text)
  const mentioned = restaurantCorrection(text)
  const correction = mentioned && parsed.restaurant && sameName(mentioned, parsed.restaurant) ? mentioned : null
  const corrected = !!correction || (parsed.restaurant != null && parsed.query != null && sameName(parsed.query, parsed.restaurant))
  const differentDish = parsed.query !== null && previous?.intent.query != null
    && !sameName(variantBase(parsed.query), variantBase(previous.intent.query))
  const genericNewSearch = parsed.action === 'search' && parsed.query === null
    && /^\s*(?:please\s+)?(?:find|search|show\s+me|look\s+for)\b/i.test(text)
    && !/\b(?:same|also|instead|cheaper|more expensive)\b/i.test(text)
  const freshSearch = parsed.action === 'search' && parsed.query !== null
    && /^\s*(?:please\s+)?(?:find|search|show\s+me|look\s+for|switch\s+to)\b/i.test(text)
    && !/\b(?:same|again|also|those|these)\b/i.test(text)
  const replacingSearch = parsed.action !== 'swap' && !corrected && (freshSearch || genericNewSearch || differentDish)
  const newRequest = explicitReset || replacingSearch
  const prior = explicitReset ? null : previous
  const old = newRequest ? undefined : prior?.intent
  const safety = explicitReset ? undefined : previous?.intent
  const diet = (!parsed.diet || parsed.diet === 'any') && safety?.diet ? safety.diet : parsed.diet
  const allergens = [...new Set([...(safety?.allergens ?? []), ...(parsed.allergens ?? [])])]
  const shorterName = old?.query && parsed.query && old.query.toLowerCase().includes(parsed.query.toLowerCase())
  const budgetMatch = /\b(?:budget(?:\s+(?:cap|for\s+(?:this|the)\s+order))?(?:\s+(?:is|of|up\s+to|at\s+most))?|under|below|up\s+to|no\s+more\s+than|max(?:imum)?(?:\s+budget)?(?:\s+for\s+(?:this|the)\s+order)?(?:\s+is|\s+of)?)\s*(?:INR|Rs\.?|₹)?\s*([0-9]{1,5})\b/i.exec(text)
  const etaMatch = /\b(?:delivery\s+)?(?:must\s+be\s+)?(?:within|in|under|below|at\s+most|no\s+more\s+than|maximum(?:\s+delivery\s+time)?(?:\s+is|\s+of)?)\s*([0-9]{1,3})\s*(?:minutes?|mins?)\b/i.exec(text)
  const budget = budgetMatch && !/^\s*(?:minutes?|mins?)\b/i.test(text.slice(budgetMatch.index + budgetMatch[0].length))
    ? Number(budgetMatch[1]) : null
  const intent = {
    ...parsed,
    query: old && (corrected || shorterName) ? old.query : parsed.query ?? old?.query ?? null,
    restaurant: correction ?? parsed.restaurant ?? old?.restaurant ?? null,
    quoted_price_inr: parsed.quoted_price_inr ?? old?.quoted_price_inr ?? null,
    quantity: parsed.quantity ?? old?.quantity ?? null,
    diet, allergens: allergens.length ? allergens : null,
    budget_inr: budget ?? old?.budget_inr ?? null,
    max_eta: etaMatch ? Number(etaMatch[1]) : old?.max_eta ?? null,
    spice: parsed.spice ?? old?.spice ?? null,
    min_rating: parsed.min_rating ?? old?.min_rating ?? null,
    selected_item: parsed.selected_item,
  }
  return {
    version: 1, intent,
    spice_preference: /\b(spicy|hot)\b/i.test(positiveSearchText(text)) ? 'spicy' : /\bmild\b/i.test(positiveSearchText(text)) ? 'mild' : newRequest ? null : prior?.spice_preference ?? null,
    options: [], selection_expires_at: null,
  }
}

export function displayOptions(request: ActiveRequest, matches: Payloads['SearchResult']['matches'], now: number) {
  request.options = matches.flatMap(({ restaurant, dishes }) => dishes.map(dish => ({
    restaurant_id: restaurant.restaurant_id, dish_id: dish.dish_id,
    unit_price_inr: dish.unit_price_inr, eta_minutes: dish.eta_minutes,
  })))
  request.selection_expires_at = request.options.length ? new Date(now + 300000).toISOString() : null
}
