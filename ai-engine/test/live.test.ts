import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { createGenie } from '../src/genie.js'
import type { ToolName, ToolPayloads } from '../src/ports.js'
import { readProviderConfig } from '../src/provider.js'
import { createInMemoryChatStore, fixtures } from './fakes.js'

const liveMode = process.env.RUN_GENIE_LIVE
const fullCases = [
  { name: 'filtered search', text: 'Find vegetarian dosa under 400 rupees.', kind: 'suggestions' },
  { name: 'cart read', text: 'Show me my cart.', kind: 'cart' },
  { name: 'vague request', text: 'Find me something tasty.', kind: 'question' },
  { name: 'diet conflict', text: 'Add chicken. I want nonvegetarian food.', kind: 'refusal' },
  { name: 'order cancellation', text: 'Cancel my order.', kind: 'message' },
] as const
const cases = liveMode === 'smoke' ? fullCases.slice(0, 1) : fullCases

it.skipIf(liveMode !== '1' && liveMode !== 'smoke')('runs live model cases with replay commerce data', async () => {
  const config = readProviderConfig(process.env)
  if (!config.apiKey) throw new Error('GROQ_API_KEY is required for live cases. No requests were sent.')
  if (config.limits.daily < cases.length) throw new Error('The daily limit is below the number of live cases.')

  const genie = createGenie({
    mode: 'live',
    loadProfile: async () => fixtures.Profile,
    chatStore: createInMemoryChatStore(),
    openToolClient: async () => ({
      async call<Name extends ToolName>(name: Name): Promise<ToolPayloads[Name]['output']> {
        switch (name) {
          case 'view_cart': return fixtures.Cart as ToolPayloads[Name]['output']
          case 'search_restaurants': return fixtures.SearchResult as ToolPayloads[Name]['output']
          default: throw new Error('The live test permits only read operations.')
        }
      },
      async close() {},
    }),
  })
  const results = []
  for (const [index, entry] of cases.entries()) {
    if (index > 0 && index % config.limits.rpm === 0) await setTimeout(60_100)
    const response = await genie.runTurn(
      { scope: 'eval', request_id: randomUUID(), user_id: randomUUID() },
      { action: 'message', turn_id: randomUUID(), text: entry.text },
    )
    results.push({
      case: entry.name, model: config.model, mode: response.mode, kind: response.kind,
      usage: response.usage, passed: response.mode === 'live' && response.kind === entry.kind,
    })
  }
  console.log(JSON.stringify(results))
  expect(results.map(({ passed }) => passed)).toEqual(cases.map(() => true))
}, 320_000)
