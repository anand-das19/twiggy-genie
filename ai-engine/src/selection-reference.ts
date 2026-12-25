import { sameName } from './dish-name.js'
import { maxSelections } from './intent.js'

const numbers: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
const number = '(?:\\d{1,2}(?:st|nd|rd|th)?|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten)'
const ordinal = '(?:\\d{1,2}(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)'
const references = new RegExp(`(?:^\\s*|[,;]\\s*(?:the\\s+)?|\\b(?:add|choose|select|pick|remove|swap|change|set|use|and)\\s+(?:the\\s+)?|\\bthe\\s+)(?:(?:option|item|choice|number)\\s+(${number})|(${ordinal})\\s+(?:one|item|dish|option|choice))\\b`, 'gi')

export function userSelection(text: string): { position: number | null; conflict: boolean } {
  const standalone = /^\s*(\d{1,2})(?:st|nd|rd|th)?[.!]?\s*$/i.exec(text)
  const values = [...text.matchAll(references)].map(match => match[1] ?? match[2])
  if (standalone) values.push(standalone[1])
  const positions = [...new Set(values.map(value => numbers[value.toLowerCase()] ?? Number.parseInt(value, 10)))]
  const invalid = positions.some(position => position < 1 || position > maxSelections)
  return { position: positions.length === 1 && !invalid ? positions[0] : null, conflict: positions.length > 1 || invalid }
}

export function mentionsName(text: string, name: string) {
  const tokens = (value: string) => value.match(/[\p{L}\p{N}]+/gu)?.map(word => word.toLowerCase()) ?? []
  const haystack = tokens(text)
  const needle = tokens(name)
  return needle.length > 0 && haystack.some((_, i) => sameName(haystack.slice(i, i + needle.length).join(' '), name))
}
