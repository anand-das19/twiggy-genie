import type { Intent } from './intent.js'

const genericWords = new Set('a an some something food dish dishes meal meals breakfast lunch dinner snack snacks light hearty tasty delicious spicy hot mild vegetarian veg jain eggetarian egg nonvegetarian nonveg'.split(' '))
const spiceWords = /\b(spicy|spice|hot|mild)\b/i
const explicitSpice = /\b(?:spice|spicy|heat)\s*(?:level|rating|minimum|of|at least|at|:|=)*\s*(?:[1-5]|one|two|three|four|five)\b|\b(?:[1-5]|one|two|three|four|five)\s*(?:out of 5|\/5|spice|spicy|heat)\b/i

export function searchIntent(intent: Intent, text: string) {
  const spicePreference = spiceWords.test(text) && !explicitSpice.test(text)
  const requiresSpiceQuestion = spicePreference && /\b(must|only|minimum|at least|exactly|no less)\b/i.test(text)
  const queryWords = intent.query?.toLowerCase().split(/[\s-]+/) ?? []
  const named = /["“”]|\b(named|called|restaurant)\b/i.test(text)
  const genericQuery = !named && queryWords.length > 0 && queryWords.every((word) => genericWords.has(word))
  return {
    intent: { ...intent, query: genericQuery ? null : intent.query, spice: spicePreference ? null : intent.spice },
    spicePreference,
    requiresSpiceQuestion,
  }
}
