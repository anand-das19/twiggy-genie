import type { Intent } from './intent.js'

const genericWords = new Set('a an some something food dish dishes meal meals breakfast lunch dinner snack snacks light hearty tasty delicious spicy hot mild vegetarian veg jain eggetarian egg nonvegetarian nonveg'.split(' '))
const spiceWords = /\b(spicy|spice|hot|mild)\b/i
const explicitSpice = /\b(?:spice|spicy|heat)\s*(?:level|rating|minimum|of|at least|at|:|=)*\s*(?:[1-5]|one|two|three|four|five)\b|\b(?:[1-5]|one|two|three|four|five)\s*(?:out of 5|\/5|spice|spicy|heat)\b/i

export function positiveSearchText(text: string) {
  return text.split(/(?:[.!?;]\s*|\s+)(?:i\s+)?(?:no longer want|do not want|don['’]t want)\b/i)[0]
}

export function searchIntent(intent: Intent, text: string) {
  const positive = positiveSearchText(text)
  const spicePreference = spiceWords.test(positive) && !explicitSpice.test(positive)
  const requiresSpiceQuestion = spicePreference && /\b(must|only|minimum|at least|exactly|no less)\b/i.test(positive)
  const qualifiers: Partial<Record<NonNullable<Intent['diet']>, RegExp>> = {
    veg: /^(?:vegetarian|veg)\s+/i, jain: /^jain\s+/i,
    eggetarian: /^eggetarian\s+/i, nonveg: /^(?:nonvegetarian|nonveg|non-veg)\s+/i,
  }
  const qualifier = intent.diet ? qualifiers[intent.diet] : undefined
  const named = /["“”]|\b(named|called|restaurant)\b/i.test(positive)
  const query = !named && qualifier && intent.query ? intent.query.replace(qualifier, '').trim() || null : intent.query
  const queryWords = query?.toLowerCase().split(/[\s-]+/) ?? []
  const genericQuery = !named && queryWords.length > 0 && queryWords.every((word) => genericWords.has(word))
  return {
    intent: { ...intent, query: genericQuery ? null : query, spice: spicePreference ? null : intent.spice },
    spicePreference,
    requiresSpiceQuestion,
  }
}
