import type { Intent } from './intent.js'

const genericWords = new Set('a an some something food dish dishes meal meals breakfast lunch dinner snack snacks light hearty tasty delicious spicy hot mild vegetarian veg jain eggetarian egg nonvegetarian nonveg'.split(' '))
const spiceWords = /\b(spicy|spice|hot|mild)\b/i
const explicitSpice = /\b(?:spice|spicy|heat)\s*(?:level|rating|minimum|of|at least|at|:|=)*\s*(?:[1-5]|one|two|three|four|five)\b|\b(?:[1-5]|one|two|three|four|five)\s*(?:out of 5|\/5|spice|spicy|heat)\b/i

export function positiveSearchText(text: string) {
  return text.split(/(?:[.!?;]\s*|\s+)(?:i\s+)?(?:no longer want|do not want|don['’]t want)\b/i)[0]
}

export type RankingPreference = 'best' | 'cheapest' | 'fastest' | 'highest_rated'
export function rankingPreference(text: string): RankingPreference | null {
  const positive = positiveSearchText(text)
  if (/\b(highest|top)\s+rated\b/i.test(positive)) return 'highest_rated'
  if (/\b(cheapest|lowest\s+priced)\b/i.test(positive)) return 'cheapest'
  if (/\b(fastest|quickest)\b/i.test(positive)) return 'fastest'
  if (/\bbest\b/i.test(positive)) return 'best'
  return null
}

// A plain topic change is a read-only search, even when the cart is populated.
// Leave qualifiers, restrictions and explicit cart operations to structured extraction.
export function switchedTopic(text: string): Intent | null {
  const match = /^\s*(?:please\s+)?switch\s+(?:my search\s+)?to\s+([\p{L}][\p{L} -]{0,47})[.!?]?\s*$/iu.exec(text)
  const query = match?.[1].trim()
  if (!query || /\b(?:my|it|this|that|one|same|cart|order|item|change|add|replace|remove|instead|and|or|with|without|no|exclude|only|avoid|allergy|under|within|from|at|for|veg|vegetarian|nonveg|nonvegetarian|egg|eggetarian|jain|vegan)\b/i.test(query)
    || spiceWords.test(query) || rankingPreference(query)) return null
  return { action: 'search', query, quantity: null, selected_item: null, restaurant: null, quoted_price_inr: null,
    diet: null, allergens: null, budget_inr: null, min_rating: null, spice: null, max_eta: null }
}

export function searchIntent(intent: Intent, text: string) {
  const positive = positiveSearchText(text)
  const searchCommand = /^\s*(?:please\s+)?(?:show\s+me|find|search(?:\s+for)?|look\s+for|get\s+me|i\s+want|i['’]d\s+like)\b/i.test(positive)
  const spicePreference = spiceWords.test(positive) && !explicitSpice.test(positive)
  const requiresSpiceQuestion = spicePreference && /\b(must|only|minimum|at least|exactly|no less)\b/i.test(positive)
  const qualifiers: Partial<Record<NonNullable<Intent['diet']>, RegExp>> = {
    veg: /^(?:vegetarian|veg)\s+/i, jain: /^jain\s+/i,
    eggetarian: /^eggetarian\s+/i, nonveg: /^(?:nonvegetarian|nonveg|non-veg)\s+/i,
  }
  const qualifier = intent.diet ? qualifiers[intent.diet] : undefined
  const named = /["“”]|\b(named|called|restaurant)\b/i.test(positive)
  const commandPrefix = /^\s*(?:please\s+)?(?:show\s+me|find|search(?:\s+for)?|look\s+for|get\s+me|i\s+want|i['’]d\s+like)\s+/i
  const rankPrefix = /^(?:the\s+)?(?:best|cheapest|lowest\s+priced|fastest|quickest|highest\s+rated|top\s+rated)\s+/i
  const phrase = positive.trim().replace(commandPrefix, '').replace(/[.!?]+$/, '')
  const subject = phrase.replace(rankPrefix, '')
  const simpleSubject = !named && searchCommand && !spiceWords.test(subject)
    && !/\b(?:me|my|us|those|these|more|other|anything|same|choices|options|something|some|a|an|all|any|rated|rating|star|stars|above|at|by|over|minutes?|minutes|please|number|item|option)\b/i.test(subject)
    && /^[\p{L}][\p{L} -]{0,47}$/u.test(subject)
    && !/\b(?:under|below|less|within|without|no|from|near|and|or|with|for|than|if|allergy|avoid|exclude|instead|cart|order|add)\b/i.test(subject)
  const rankedSearch = simpleSubject && subject !== phrase
  const readOnly = simpleSubject && (rankedSearch || /^\s*(?:please\s+)?(?:show\s+me|find|search|look\s+for)\b/i.test(positive))
  // The whole phrase is a food name. A ranking is not a minimum rating.
  // Preserve all safety slots, even when extraction gives a different action.
  let query = readOnly && (rankedSearch || intent.action === 'clarify' || !intent.query
    || !intent.query.toLowerCase().includes(subject.toLowerCase())) ? subject : intent.query
  if (!named && searchCommand && query) query = query.replace(commandPrefix, '').replace(/[.!?]+$/, '').trim() || null
  if (!named && query) query = query.replace(rankPrefix, '')
  if (!named && qualifier && query) query = query.replace(qualifier, '').trim() || null
  const queryWords = query?.toLowerCase().split(/[\s-]+/) ?? []
  const genericQuery = !named && queryWords.length > 0 && queryWords.every((word) => genericWords.has(word))
  return {
    intent: { ...intent,
      ...(readOnly ? { restaurant: null, min_rating: null } : {}),
      action: rankedSearch || (intent.action === 'clarify' && searchCommand) ? 'search' : intent.action,
      query: genericQuery ? null : query, spice: readOnly || spicePreference ? null : intent.spice },
    spicePreference,
    requiresSpiceQuestion,
    ranking: rankingPreference(text),
  }
}
