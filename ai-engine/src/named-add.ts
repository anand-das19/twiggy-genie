import type { Intent } from './intent.js'
import { searchQueryLimit } from './intent.js'

// A fully specified, single named addition is a command, not an LLM prediction.
// Only consume the entire message when it has no unhandled requirements.
// Complex/qualified messages still go through the existing structured extractor.
const start = /^(?:please\s+)?(?:(?:can|could|would) you\s+(?:please\s+)?)?(?:add|put|order)\s+/i
const previewTail = /(?:,?\s+(?:and then|and|then)\s+)(?:show(?:\s+me)?\s+(?:(?:my|the|an)\s+)?(?:order\s+)?preview|preview\s+(?:my\s+|the\s+)?order)$/i
const cartTail = /\s+(?:to|in|into)\s+(?:(?:my|the)\s+)?cart$/i
const amount = /^(?:exactly\s+)?(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+/i
const numbers: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
const priceTail = /(?:,?\s+(?:priced\s+at|price\s+of|costing|costs?|for|at)\s+)(?:₹\s*|INR\s*|Rs\.?\s*)?(\d{1,5})(?:\s*(?:rupees|INR))?$/i
const unsafeOrQualified = /\b(?:if|unless|without|not|never|avoid|except|under|below|within|budget|only|instead|no|exclude|allergy|allergic|and|or|then|confirm|cancel|swap|replace|remove|preview|place|more|less|cheaper|cheapest|fastest|best|option|ordinal|first|second|third)\b/i

// A trailing preview is a read operation after the mutation, not an alternate intent.
export function withoutRequestedPreview(text: string): string {
  if (!start.test(text.trim())) return text
  return text.trim().replace(/[.!]+$/, '').replace(previewTail, '').trim()
}

export function namedAdd(text: string): Intent | null {
  let value = text.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' ')
  if (!start.test(value)) return null
  value = value.replace(start, '').replace(previewTail, '').replace(cartTail, '').trim()
  const count = amount.exec(value)
  const quantity = count ? (numbers[count[1].toLowerCase()] ?? Number(count[1])) : null
  if (count) value = value.slice(count[0].length)
  const parts = /^(.+?)\s+from\s+(.+)$/i.exec(value)
  if (!parts) return null
  const query = parts[1].trim().replace(/^the\s+/i, '')
  let restaurant = parts[2].trim()
  const price = priceTail.exec(restaurant)
  const quoted_price_inr = price ? Number(price[1]) : null
  if (price) restaurant = restaurant.slice(0, price.index).trim()
  if (!query || !restaurant || Array.from(query).length > searchQueryLimit || Array.from(restaurant).length > 96
    || (quantity !== null && (quantity < 1 || quantity > 20))
    || (quoted_price_inr !== null && (quoted_price_inr < 1 || quoted_price_inr > 50000))
    || unsafeOrQualified.test(query) || unsafeOrQualified.test(restaurant)
    || !/^[\p{L}\p{N}][\p{L}\p{N}\s()'’&.-]*$/u.test(query)
    || !/^[\p{L}\p{N}][\p{L}\p{N}\s()'’&.-]*$/u.test(restaurant)
    || /^(?:it|that|this|same|the same|one|dish|item|regular|large|combos?|special)$/i.test(query)
    || /\b(?:INR|Rs\.?|rupees)\b|\b\d+\s+one\b/i.test(query)
    || /\b(?:from|to|for|priced|price|costing|costs?)\b/i.test(restaurant)) return null
  return {
    action: 'add', query, restaurant, quoted_price_inr, quantity, selected_item: null,
    diet: null, allergens: null, budget_inr: null, max_eta: null, min_rating: null, spice: null,
  }
}
