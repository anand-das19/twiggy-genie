import type { Payloads } from './ports.js'

// Compare words independently of case and punctuation.
const words = (value: string) => [...value.matchAll(/[\p{L}\p{N}]+/gu)].map(match => match[0].toLowerCase())
export const sameName = (a: string, b: string) => words(a).join(' ') === words(b).join(' ')
const suffix = /\s*\(([^()]{1,40})\)\s*$|\s+(regular|large|combo|special)\s*$/i

export function explicitDishName(query: string | null, text: string, previous: Payloads['SearchResult']['matches']) {
  if (!query) return null
  // The model can omit or change the suffix. Find the base in the actual message.
  const base = query.replace(suffix, '').trim()
  const baseWords = words(base)
  if (!baseWords.length) return null
  const tokens = [...text.matchAll(/[\p{L}\p{N}]+/gu)]
  for (let i = 0; i <= tokens.length - baseWords.length; i++) {
    if (!baseWords.every((word, j) => tokens[i + j][0].toLowerCase() === word)) continue
    const end = tokens[i + baseWords.length - 1]
    const rest = text.slice(end.index! + end[0].length)
    const variant = /^\s*\(([^()\r\n]{1,40})\)/.exec(rest)?.[1]
      ?? /^\s*[-–—,:]?\s*(regular|large|combo|special)\b/i.exec(rest)?.[1]
    if (!variant) continue
    const name = `${base} (${variant.trim()})`
    // Prefer the spelling of a previously displayed exact name, if unique.
    const displayed = previous.flatMap(match => match.dishes).filter(dish => sameName(dish.name, name))
    return { base, name: displayed.length ? displayed[0].name : name }
  }
  return null
}

export function hasVariantSuffix(query: string | null) {
  return Boolean(query && suffix.test(query))
}

export function variantBase(query: string) {
  return query.replace(suffix, '').trim()
}
