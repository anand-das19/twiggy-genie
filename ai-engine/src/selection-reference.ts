import { sameName } from './dish-name.js'
import { maxSelections } from './intent.js'
import type { Payloads } from './ports.js'

const numbers: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
const ordinal = '(?:\\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)'
const number = '(?:\\d+(?:st|nd|rd|th)?|one|two|three|four|five|six|seven|eight|nine|ten)'
const references = new RegExp('\\b(?:option|item|choice|number)\\s*#?\\s*(' + number
  + ')\\b|\\b(' + ordinal + ')\\s+(?:one|item|dish|option|choice)\\b|(?:^|\\s)#(\\d+)\\b', 'gi')
const qualifiedOrdinal = new RegExp('\\b(' + ordinal + ')(?=\\s+(?:at|for|from|priced|costing|with)\\b|[,;])', 'gi')
const bareOrdinal = new RegExp('^(?:(?:add|select|choose|pick|take)\\s+)?(?:the\\s+)?(' + ordinal + '|\\d+)[.!?]?$', 'i')

export function userSelection(text: string): { position: number | null; conflict: boolean } {
  const values = [...text.matchAll(references)].map(match => match[1] ?? match[2] ?? match[3])
  for (const match of text.matchAll(qualifiedOrdinal)) values.push(match[1])
  const bare = bareOrdinal.exec(text.trim())
  if (bare && (!/^\d+$/.test(bare[1]) || /^\d+[.!?]?$/.test(text.trim()))) values.push(bare[1])
  const positions = [...new Set(values.map(value => numbers[value.toLowerCase()] ?? Number.parseInt(value, 10)))]
  const invalid = positions.some(position => position < 1 || position > maxSelections)
  return { position: positions.length === 1 && !invalid ? positions[0] : null, conflict: positions.length > 1 || invalid }
}

const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
export function mentionsName(text: string, name: string) {
  const haystack = words(text)
  const needle = words(name)
  return needle.length > 0 && haystack.some((_, i) => needle.every((word, j) => haystack[i + j] === word))
}

type Matches = Payloads['SearchResult']['matches']
const pricePattern = /(?:\b(?:priced\s+at|price\s+of|costing|costs?|at(?=\s+\d{2,5}\b))\s*(?:₹|inr|rs\.?)?|₹|\b(?:inr|rs\.?))\s*(\d+)\b|\b(?:the\s+)?(\d{2,5})\s+(?=one\b)/gi
const limitPrefix = /\b(?:under|below|up to|at most|no more than|budget|limit|cap|maximum)(?:\s+(?:is|of))?\s*$/i
const ranked = /\b(cheaper|cheapest|least expensive|lowest priced|more expensive|most expensive|highest priced)\b/i
const pick = /^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:add|put|order|choose|select|pick|take|get me|i(?:['’]ll| will) (?:take|have)|i want)\b/i
const filler = new Set('a an the this that it one item dish choice option same from at for of in into to my cart please and then show me preview order'.split(' '))

export function statedPrices(text: string) {
  const prices = [...text.matchAll(pricePattern)].filter(m => !limitPrefix.test(text.slice(0, m.index)))
  return [...new Set(prices.map(m => Number(m[1] ?? m[2])))]
}

// Every explicit constraint narrows the same ordered list. A position always
// addresses the original list, even when the price or restaurant narrows it.
export function contextualSelection(text: string, matches: Matches) {
  const ordinalRef = userSelection(text)
  const prices = statedPrices(text)
  const entries = matches.flatMap(({ restaurant, dishes }) => dishes.map(dish => ({ restaurant, dish })))
  const restaurants = matches.filter(m => mentionsName(text, m.restaurant.name))
  const names = entries.map(entry => entry.dish.name).filter(name => mentionsName(text, name))
  const specific = names.filter(name => !names.some(other => !sameName(name, other) && mentionsName(other, name)))
  const variants = [...text.matchAll(/\b(regular|large|combo|special)s?\b/gi)].map(m => m[1])
  const rank = ranked.exec(text)?.[1]
  const raw = text.trim().replace(/[.!?]+$/, '').replace(/\bcombos\b/gi, 'combo')
  const selecting = pick.test(raw)
  const withoutVerb = raw.replace(pick, '').trim()
  const amount = selecting ? /^(?:exactly\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\b/i.exec(withoutVerb) : null
  const count = amount?.[1]?.toLowerCase()
  const quantity = count ? numbers[count] ?? (count === 'a' || count === 'an' ? 1 : Number(count)) : null
  const quantityError = quantity !== null && (quantity < 1 || quantity > 20)
  const contextWords = /\b(same|this|that|it)\b|\bone\s+from\b/i.test(raw)
  const hasOrdinal = ordinalRef.position !== null || ordinalRef.conflict
  const qualified = !!(prices.length || variants.length || rank || contextWords || hasOrdinal)
  const recognized = qualified || (specific.length > 0 && (selecting || restaurants.length > 0 || sameName(raw, specific[0])))
    || (restaurants.length > 0 && !/\b(find|show|search|said|instead|change)\b/i.test(raw))
  const explicitSearch = /^(?:please\s+)?(?:show|find|search|look|switch|change|i said|instead|start over|new request|new order|forget that)\b/i.test(raw)
  const grouped = matches.length > 1 && matches.some(m => m.dishes.length > 1)
  const outOfRange = ordinalRef.position !== null && ordinalRef.position > entries.length
  const conflict = ordinalRef.conflict || prices.length > 1 || restaurants.length > 1 || outOfRange
    || (ordinalRef.position !== null && grouped)
  let candidates = entries.map((entry, i) => ({ ...entry, position: i + 1 })).filter(({ restaurant, dish }) =>
    restaurants.every(m => m.restaurant.restaurant_id === restaurant.restaurant_id)
    && specific.every(name => sameName(name, dish.name))
    && variants.every(variant => mentionsName(dish.name, variant)))
  if (rank && candidates.length) {
    const amounts = candidates.map(c => c.dish.unit_price_inr)
    const edge = /more|most|highest/i.test(rank) ? Math.max(...amounts) : Math.min(...amounts)
    candidates = candidates.filter(c => c.dish.unit_price_inr === edge)
  }
  candidates = candidates.filter(c => prices.every(price => c.dish.unit_price_inr === price)
    && (ordinalRef.position === null || ordinalRef.position === c.position))
  // Only bypass extraction when all meaningful words belong to this selection.
  const rest = withoutVerb.replace(references, ' ').replace(qualifiedOrdinal, ' ').replace(bareOrdinal, ' ').replace(pricePattern, ' ').replace(ranked, ' ')
  let remaining = ' ' + words(rest).join(' ') + ' '
  for (const phrase of [...restaurants.map(m => m.restaurant.name), ...specific, ...variants]) {
    remaining = remaining.replace(' ' + words(phrase).join(' ') + ' ', ' ')
  }
  if (amount) remaining = remaining.replace(/^\s*(?:exactly\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\b/i, ' ')
  const residual = words(remaining).filter(word => !filler.has(word))
  const partial = residual.join(' ')
  const partialDish = partial && (contextWords || selecting || hasOrdinal || qualified) && entries.some(e => mentionsName(e.dish.name, partial))
  if (partialDish) {
    candidates = candidates.filter(c => mentionsName(c.dish.name, partial))
  }
  const positions = new Set(candidates.map(c => c.position))
  let index = 0
  const narrowed = matches.flatMap(match => {
    const dishes = match.dishes.filter(() => positions.has(++index))
    return dishes.length ? [{ ...match, dishes, eta_minutes: dishes[0].eta_minutes }] : []
  })
  const request = raw.replace(/\b(?:and |then )?show (?:me )?(?:(?:the|my) )?(?:order )?preview$/i, '')
  const information = explicitSearch || (text.trim().endsWith('?') && !selecting)
    || /^(?:what|who|when|which|is|are|does|how|tell|can i|could i)\b/i.test(request)
    || /\b(?:show|find|search)\b/i.test(request)
  const complete = !information && recognized && (residual.length === 0 || !!partialDish)
    && !/\b(?:if|unless|without|not|never|avoid|except|under|below|within|budget|only|instead|no|don't|don’t)\b/i.test(raw)
    && !/\b(?:and|then)\s+(?:add|order|put|cancel|remove|replace|swap|confirm)\b/i.test(raw)
  return {
    ordinalRef, information, recognized: recognized && !explicitSearch, complete, prices, hasOrdinal, quantity, quantityError, conflict, outOfRange, grouped,
    position: !conflict && recognized && candidates.length === 1 ? candidates[0].position : null,
    ambiguous: recognized && (conflict || candidates.length !== 1),
    matches: narrowed,
  }
}
