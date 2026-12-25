import { Ajv2020 } from 'ajv/dist/2020.js'
import contracts from '../../contracts/schemas.json' with { type: 'json' }
import type { Payloads } from './ports.js'

const actions = [
  'search', 'add', 'set_quantity', 'remove', 'swap',
  'view_cart', 'preview', 'cancel_request', 'clarify',
] as const

export interface Intent {
  action: typeof actions[number]
  query: string | null
  quantity: number | null
  selected_item: number | null
  diet: Payloads['Diet'] | null
  allergens: Payloads['Allergen'][] | null
  budget_inr: number | null
  min_rating: number | null
  spice: number | null
  max_eta: number | null
  restaurant?: string | null
  quoted_price_inr?: number | null
}

const { Allergen, Search, SearchResult, Constraints, Cart } = contracts.$defs
export const searchQueryLimit = Search.properties.query.maxLength
export const maxSelections = Math.max(
  Cart.properties.items.maxItems,
  SearchResult.properties.matches.maxItems
    * SearchResult.properties.matches.items.properties.dishes.maxItems,
)
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] })
const properties = {
  action: { type: 'string', enum: actions },
  query: nullable({ ...Search.properties.query, pattern: '\\S' }),
  quantity: nullable(Search.properties.quantity),
  selected_item: nullable({ type: 'integer', minimum: 1, maximum: maxSelections }),
  diet: nullable(contracts.$defs.Diet),
  allergens: nullable({
    type: 'array',
    items: Allergen,
    maxItems: Constraints.properties.exclude_allergens.maxItems,
    uniqueItems: true,
  }),
  budget_inr: nullable(Constraints.properties.max_total_inr),
  min_rating: nullable(Search.properties.min_rating),
  spice: nullable(Search.properties.spice),
  max_eta: nullable(Search.properties.max_eta),
  restaurant: nullable({ type: 'string', minLength: 1, maxLength: 96 }),
  quoted_price_inr: nullable({ type: 'integer', minimum: 1, maximum: 50000 }),
} satisfies Record<keyof Intent, object>

export const intentSchema = {
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties).filter((name) => name !== 'restaurant' && name !== 'quoted_price_inr'),
}

const validate = new Ajv2020({ ownProperties: true }).compile<Intent>(intentSchema)

export class InvalidIntentError extends Error {
  constructor() {
    super('The model returned an invalid intent.')
    this.name = 'InvalidIntentError'
  }
}

export function parseIntent(value: unknown): Intent {
  if (!validate(value)) {
    throw new InvalidIntentError()
  }
  return { ...value, query: value.query?.trim() ?? null }
}
